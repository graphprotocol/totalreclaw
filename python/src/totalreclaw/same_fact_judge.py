"""Same-fact judge contract: prompt, answer parser, plan/resolve (pure, no I/O).

Python side of ``rust/totalreclaw-core/src/same_fact_judge.rs`` (internal plan
2026-12-01, phase P0). Cosine and word overlap cannot tell a paraphrase from a
changed value, so the clients ask the LLM they already use; this module holds
the part every client shares:

* :func:`judge_prompt`: the measured prompt, as ``{"system", "user"}``.
* :func:`parse_judge_answer`: a model reply to one of the seven relation words
  (``"SAME"`` ... ``"UNRELATED"``) or ``None``.
* Write gate: :func:`plan_judged_write` picks the pairs to judge; the caller
  asks the LLM; :func:`resolve_judged_write` maps the verdicts to an action.
* Forget guard: :func:`plan_forget_judge` and :func:`resolve_forget_judge`.
* Second look at an ``UPDATE`` verdict: :func:`update_check_prompt` and
  :func:`parse_update_check`.

Every function uses the ``totalreclaw_core`` binding when the installed wheel
has it and the identical pure-Python rules otherwise (same parity fixture,
``tests/parity/fixtures/same-fact-judge-v1.json``). Plans and decisions are
plain JSON-compatible dicts with the shapes documented on the core functions.
The caller makes the LLM calls between plan and resolve and must never log
fact text.
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any, Iterable, Optional, Sequence

from . import forget_guard as _fg
from . import write_gate as _wg
from .vectors import finite_vector

logger = logging.getLogger(__name__)

#: Core ``JUDGE_FLOOR_WRITE``.
JUDGE_FLOOR_WRITE = 0.64
#: Core ``JUDGE_FLOOR_FORGET``.
JUDGE_FLOOR_FORGET = 0.63
#: Core ``JUDGE_MAX_PAIRS_PER_FACT``.
JUDGE_MAX_PAIRS_PER_FACT = 2

#: ``reason`` of a forget match decided by the judge.
FORGET_REASON_JUDGE = "judge"
#: ``reason`` of the match returned for a deletion note (its ``id`` is empty).
FORGET_REASON_REQUEST = "forget_request"

RELATIONS = ("SAME", "SUBSET", "SUPERSET", "UPDATE", "NEGATION", "RELATED", "UNRELATED")

# The text below is byte-identical to the eval that measured the judge
# (testbed/same-fact-judge, internal repo) and to core's
# prompts/same-fact-judge.md. A prompt change needs a new eval run.
SYSTEM_PROMPT = "You classify the relation between two stored facts about a user. Answer with JSON only."

_DEFINITIONS = """Relation of the CANDIDATE fact to the EXISTING fact (both are statements stored in a personal memory about one user):
SAME: a paraphrase; the same information, nothing added or lost (word overlap may be zero: "does not eat meat" = "is vegetarian").
SUBSET: the candidate restates only part of the existing fact and adds nothing new (existing is longer and contains it).
SUPERSET: the candidate contains the existing fact plus extra detail (the existing fact is a part of the candidate).
UPDATE: same subject and same slot, but the value changed or the state ended: moved city, new job, "no longer", "used to", 3 kids -> 4 kids, a time or number changed, a plan replaced.
NEGATION: the candidate flatly denies the existing fact with no time marker and no new value ("is not vegetarian" against "is vegetarian").
RELATED: same subject or topic, but a different fact (a different slot, a different person, or a different item). It does not repeat, change, or deny the existing fact.
UNRELATED: a different subject and topic."""

_LINE_BREAKS_RE = re.compile("[\n\r\x0b\x0c\x1c\x1d\x1e\x85  ]")
_WS = "".join(sorted(_wg._WHITE_SPACE))  # Rust char::is_whitespace


def _core():
    try:
        import totalreclaw_core

        return totalreclaw_core
    except ImportError:  # pragma: no cover - core is a hard dependency
        return None


def _core_fn(name: str):
    core = _core()
    return getattr(core, name, None) if core else None


def _single_line(value: str) -> str:
    pieces = [p.strip(_WS) for p in _LINE_BREAKS_RE.split(value or "")]
    return " ".join(p for p in pieces if p)


# ---------------------------------------------------------------------------
# Prompt
# ---------------------------------------------------------------------------


def _py_judge_prompt(existing: str, candidate: str) -> dict:
    user = (
        f"{_DEFINITIONS}\n\nEXISTING: {_single_line(existing)}\nCANDIDATE: {_single_line(candidate)}\n\n"
        f'Which relation holds? Reply {{"relation": "<one of {"|".join(RELATIONS)}>"}}.'
    )
    return {"system": SYSTEM_PROMPT, "user": user}


def judge_prompt(existing: str, candidate: str) -> dict:
    """``{"system", "user"}`` for one ``(existing, candidate)`` pair. Line
    breaks in either text are collapsed to spaces, so a fact cannot forge an
    ``EXISTING:`` or ``CANDIDATE:`` line."""
    fn = _core_fn("judge_prompt")
    if fn is not None:
        return json.loads(fn(existing or "", candidate or ""))
    return _py_judge_prompt(existing or "", candidate or "")


# ---------------------------------------------------------------------------
# Answer parser
# ---------------------------------------------------------------------------

_EDGE = ".,!?;:\"' \t\n"
_ASCII_UPPER = {c: c - 32 for c in range(ord("a"), ord("z") + 1)}


def _ascii_upper(s: str) -> str:
    return s.translate(_ASCII_UPPER)


def _ascii_lower(s: str) -> str:
    return s.translate({c: c + 32 for c in range(ord("A"), ord("Z") + 1)})


def _relation_word(word: str) -> Optional[str]:
    up = _ascii_upper(word)
    return up if up in RELATIONS else None


def _relation_value(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    return _relation_word(value.strip(_EDGE))


def _strip_think(text: str) -> str:
    """Remove closed ``<think>...</think>`` blocks (ASCII case-insensitive).
    An unclosed ``<think>`` stays, so the text does not parse."""
    lower = _ascii_lower(text)
    out: list[str] = []
    pos = 0
    while True:
        open_at = lower.find("<think>", pos)
        if open_at < 0:
            break
        close_at = lower.find("</think>", open_at + 7)
        if close_at < 0:
            break
        out.append(text[pos:open_at])
        pos = close_at + 8
    out.append(text[pos:])
    return "".join(out)


def _strip_fences(text: str) -> str:
    t = text.strip(_WS)
    if t.startswith("```"):
        rest = t[3:]
        n = 0
        while n < len(rest) and (rest[n].isascii() and (rest[n].isalnum() or rest[n] in "_-")):
            n += 1
        after = rest[n:]
        tagged = after[:1] != "" and after[0] in _WS
        t = (after if tagged else rest).lstrip(_WS)
    if t.endswith("```"):
        t = t[:-3].rstrip(_WS)
    return t.strip(_WS)


def _is_word_char(c: str) -> bool:
    return c.isalnum() or c == "_"


def _py_parse_judge_answer(raw: str) -> Optional[str]:
    text = _strip_fences(_strip_think(raw))
    try:
        data = json.loads(text)
    except ValueError:
        i = 0
        while i < len(text) and not _is_word_char(text[i]):
            i += 1
        j = i
        while j < len(text) and _is_word_char(text[j]):
            j += 1
        return _relation_word(text[i:j])
    if isinstance(data, dict):
        keys = sorted(k for k in data if isinstance(k, str) and k.lower() == "relation")
        keys.sort(key=lambda k: (k != "relation", k))
        return _relation_value(data[keys[0]]) if keys else None
    if isinstance(data, str):
        return _relation_value(data)
    return None


def parse_judge_answer(raw: object) -> Optional[str]:
    """Parse a judge reply to ``"SAME"``, ``"SUBSET"``, ``"SUPERSET"``,
    ``"UPDATE"``, ``"NEGATION"``, ``"RELATED"``, ``"UNRELATED"`` or ``None``.

    Accepted, in this order, after removing ``<think>`` blocks and code
    fences: a JSON object whose key ``relation`` (any case) holds one of the
    words (any case, edge punctuation removed); a bare JSON string; text whose
    first word is one of the words. Anything else is ``None``.
    """
    if not isinstance(raw, str):
        return None
    fn = _core_fn("parse_judge_answer")
    if fn is not None:
        return json.loads(fn(raw))
    return _py_parse_judge_answer(raw)


# ---------------------------------------------------------------------------
# Second question about an UPDATE verdict
# ---------------------------------------------------------------------------

# Byte-identical to core's prompts/update-check.md. Measured: do not edit it
# without measuring again.
UPDATE_CHECK_SYSTEM = "You check a deletion in a personal memory. Answer with JSON only."
_UPDATE_CHECK_USER = """A personal memory about one user is about to delete the STORED fact, because the NEW fact is meant to replace it.

CHANGED: NEW gives the newer state of the thing STORED is about: it changed, ended, moved, was replaced, decided, done or cancelled. STORED is out of date, even if it has details that NEW does not repeat.
COVERED: NEW repeats the point of STORED, in other words or with more detail.
SEPARATE: STORED and NEW are two different facts, events, plans, items, people or interests, and both can be true. Deleting STORED would lose a fact.

STORED: %s
NEW: %s

Which one holds? Reply {"check": "<one of CHANGED|COVERED|SEPARATE>"}."""


def _py_update_check_prompt(existing: str, candidate: str) -> dict:
    user = _UPDATE_CHECK_USER % (_single_line(existing), _single_line(candidate))
    return {"system": UPDATE_CHECK_SYSTEM, "user": user}


def update_check_prompt(existing: str, candidate: str) -> dict:
    """``{"system", "user"}``: did the thing change, or are these two separate
    facts? Asked only when an ``UPDATE`` verdict is about to replace a fact."""
    fn = _core_fn("update_check_prompt")
    if fn is not None:
        return json.loads(fn(existing or "", candidate or ""))
    return _py_update_check_prompt(existing or "", candidate or "")


def _py_parse_update_check(raw: str) -> Optional[str]:
    try:
        data = json.loads(_strip_fences(_strip_think(raw)))
    except ValueError:
        return None
    word = data.get("check") if isinstance(data, dict) else None
    word = _ascii_upper(word.strip(_EDGE)) if isinstance(word, str) else None
    return word if word in ("CHANGED", "COVERED", "SEPARATE") else None


def parse_update_check(raw: object) -> Optional[str]:
    """``"CHANGED"``, ``"COVERED"``, ``"SEPARATE"`` or ``None`` (no answer)."""
    if not isinstance(raw, str):
        return None
    fn = _core_fn("parse_update_check")
    return json.loads(fn(raw)) if fn is not None else _py_parse_update_check(raw)


# ---------------------------------------------------------------------------
# Write gate
# ---------------------------------------------------------------------------


def _candidates_for_judge(candidates: Iterable[Any]) -> list[dict]:
    out = _wg._clean_candidates(candidates)
    raw = [c for c in (candidates or []) if isinstance(c, dict)]
    for item, src in zip(out, raw):
        item["pending"] = bool(src.get("pending"))
    return out


def _rules_decision(d: dict) -> dict:
    action = "store" if d["action"] == "store" else "skip"
    return {"action": action, "match": d.get("match"), "relation": None, "judged": False}


def _py_plan_judged_write(text: str, embedding: list, candidates: list) -> dict:
    rules = _wg._py_decide(text, embedding, candidates, _wg.STORE_DEDUP_THRESHOLD, "auto")
    if rules["match"] is not None and rules["match"]["kind"] == "exact":
        return {"kind": "decided", "decision": _rules_decision(rules)}
    if not embedding:
        return {"kind": "decided", "decision": _rules_decision(rules)}
    scored: list[tuple[dict, float]] = []
    for c in candidates:
        if not c.get("id") or c.get("pinned"):
            continue
        emb = c.get("embedding")
        if not emb or len(emb) != len(embedding):
            continue
        sim = _wg._cosine(embedding, emb)
        if sim >= JUDGE_FLOOR_WRITE:
            scored.append((c, sim))
    scored.sort(key=lambda p: -p[1])  # stable: the earlier candidate wins a tie
    scored = scored[:JUDGE_MAX_PAIRS_PER_FACT]
    if not scored:
        return {
            "kind": "decided",
            "decision": {"action": "store", "match": None, "relation": None, "judged": False},
        }
    return {
        "kind": "ask",
        "pairs": [
            {"fact_id": c["id"], "text": c.get("text") or "", "pending": bool(c.get("pending")), "similarity": sim}
            for c, sim in scored
        ],
        "fallback": rules,
    }


def plan_judged_write(
    text: str,
    embedding: Optional[Sequence[float]],
    candidates: Iterable[dict],
) -> dict:
    """Pick the pairs the LLM should judge for a new fact (auto mode only).

    ``candidates`` are ``{"id", "text", "embedding"?, "pinned"?, "pending"?}``
    dicts; ``pending`` marks an earlier fact of the same extraction batch that
    is not stored yet. Returns ``{"kind": "decided", "decision": {action,
    match, relation, judged}}`` (no LLM call needed) or ``{"kind": "ask",
    "pairs": [{fact_id, text, pending, similarity}], "fallback": {action,
    match}}`` (ask the LLM about each pair in order, then call
    :func:`resolve_judged_write`; ``fallback`` is ``decide_write``'s answer).
    """
    cands = _candidates_for_judge(candidates)
    emb = finite_vector(embedding)
    fn = _core_fn("plan_judged_write")
    if fn is not None:
        return json.loads(fn(text or "", json.dumps(emb), json.dumps(cands)))
    return _py_plan_judged_write(text or "", emb, cands)


def _check_plan(what: str, plan: Any, write: bool) -> None:
    """Raise ``ValueError`` (like core) when ``plan`` lacks the shape resolve needs."""
    if not isinstance(plan, dict) or plan.get("kind") not in ("decided", "ask"):
        raise ValueError(f"{what}: invalid plan (kind must be 'decided' or 'ask')")
    if plan["kind"] == "decided":
        # Core reads a missing forget `match` as null.
        ok = isinstance(plan.get("decision"), dict) if write else True
    else:
        keys = ("fact_id", "text", "pending", "similarity") if write else ("id", "text", "cosine")
        extra = ("fallback",) if write else ()  # forget: missing fallback / unjudged read as null
        pairs = plan.get("pairs")
        ok = (
            isinstance(pairs, list)
            and all(isinstance(p, dict) and all(k in p for k in keys) for p in pairs)
            and all(k in plan for k in extra)
        )
    if not ok:
        raise ValueError(f"{what}: invalid plan shape")


def _check_verdicts(what: str, verdicts: Sequence[Optional[str]], n: int) -> list[Optional[str]]:
    vs = list(verdicts or [])
    if len(vs) != n:
        raise ValueError(f"{what}: {len(vs)} verdicts for {n} pairs")
    for v in vs:
        if v is not None and v not in RELATIONS:
            raise ValueError(f"{what}: unknown relation {v!r}")
    return vs


def _py_resolve_judged_write(text: str, plan: dict, verdicts: list) -> dict:
    _check_plan("resolve_judged_write", plan, True)
    if plan["kind"] == "decided":
        _check_verdicts("resolve_judged_write", verdicts, 0)
        return plan["decision"]
    pairs, fallback = plan["pairs"], plan["fallback"]
    vs = _check_verdicts("resolve_judged_write", verdicts, len(pairs))
    n = len(_fg._tokens_and_anchors(text)[0])

    def longer(p: dict) -> bool:
        return n > len(_fg._tokens_and_anchors(p["text"])[0])

    def jm(p: dict) -> dict:
        return {
            "fact_id": p["fact_id"], "text": p["text"], "kind": "judged",
            "similarity": p["similarity"], "pinned": False,
        }

    for p, v in zip(pairs, vs):
        if v in ("SAME", "SUBSET") or (v == "SUPERSET" and not longer(p)):
            return {"action": "skip", "match": jm(p), "relation": v, "judged": True}
    if any(v is None for v in vs):
        return _rules_decision(fallback)
    for p, v in zip(pairs, vs):
        if v in ("UPDATE", "NEGATION", "SUPERSET"):
            return {
                "action": "replace_pending" if p["pending"] else "supersede",
                "match": jm(p), "relation": v, "judged": True,
            }
    return {"action": "store", "match": None, "relation": None, "judged": True}


def resolve_judged_write(text: str, plan: dict, verdicts: Sequence[Optional[str]]) -> dict:
    """Map the verdicts (one relation word or ``None`` per pair, in pair
    order; ``None`` = no answer) to ``{"action", "match", "relation",
    "judged"}``. ``action`` is ``store``, ``skip``, ``supersede`` or
    ``replace_pending``. Rules, in order:

    1. SAME or SUBSET, or SUPERSET with a candidate that does not have more
       content tokens than the stored fact: ``skip`` (first such pair).
    2. A pair has no answer: the plan's ``fallback`` rules decide.
    3. UPDATE, NEGATION, or SUPERSET with a longer candidate: ``supersede``
       (``replace_pending`` when the pair is pending), first such pair.
    4. Otherwise ``store``.

    ``replace_pending``: drop the earlier batch fact and store the new one;
    never pass a ``pending-<i>`` id to forget. Raises ``ValueError`` when
    ``verdicts`` does not have one entry per pair.
    """
    vs = list(verdicts or [])
    fn = _core_fn("resolve_judged_write")
    if fn is not None:
        return json.loads(fn(text or "", json.dumps(plan), json.dumps(vs)))
    return _py_resolve_judged_write(text or "", plan, vs)


# ---------------------------------------------------------------------------
# Forget guard
# ---------------------------------------------------------------------------


def _py_plan_forget_judge(text: str, embedding: list, entries: list) -> dict:
    if _fg.is_forget_request(text):
        return {"kind": "decided", "match": {"id": "", "reason": FORGET_REASON_REQUEST, "cosine": None}}
    scored: list[tuple[int, float]] = []
    if embedding:
        norm = _fg._normalize_text(text)
        for i, e in enumerate(entries):
            etext = e.get("text") or ""
            if etext.strip() and _fg._normalize_text(etext) == norm:
                continue  # an exact restatement is never judged
            cos = _fg._cosine(embedding, e.get("embedding")) if e.get("embedding") else None
            if cos is not None and cos >= JUDGE_FLOOR_FORGET:
                scored.append((i, cos))
    scored.sort(key=lambda p: -p[1])
    scored = scored[:JUDGE_MAX_PAIRS_PER_FACT]
    fallback = _fg._py_match_forgotten(text, embedding or None, entries)
    if not scored:
        return {"kind": "decided", "match": fallback}
    judged = {i for i, _ in scored}
    rest = [e for i, e in enumerate(entries) if i not in judged]
    return {
        "kind": "ask",
        "pairs": [
            {"id": entries[i].get("id", ""), "text": entries[i].get("text") or "", "cosine": cos}
            for i, cos in scored
        ],
        "fallback": fallback,
        "unjudged": _fg._py_match_forgotten(text, embedding or None, rest),
    }


def _clean_entries(entries: Iterable[Any]) -> list[dict]:
    out: list[dict] = []
    for e in entries or []:
        if not isinstance(e, dict):
            continue
        emb = e.get("embedding")
        item = {"id": str(e.get("id") or ""), "text": str(e.get("text") or "")}
        if emb:
            item["embedding"] = [float(x) for x in emb]
        out.append(item)
    return out


def plan_forget_judge(
    text: str,
    embedding: Optional[Sequence[float]],
    entries: Iterable[dict],
) -> dict:
    """Pick the forgotten entries the LLM should judge for a candidate fact.

    ``entries`` are ``{"id", "text", "embedding"?}`` dicts. Returns
    ``{"kind": "decided", "match": None | {id, reason, cosine}}`` (no LLM call
    needed; a non-null match means block; a deletion note blocks with reason
    ``forget_request`` and an empty id) or ``{"kind": "ask", "pairs": [{id,
    text, cosine}], "fallback": match | None, "unjudged": match | None}``. Ask
    the LLM about each pair in order, then call :func:`resolve_forget_judge`.
    An exact restatement is never a pair: the rules catch it through
    ``unjudged``.
    """
    ents = _clean_entries(entries)
    emb = [float(x) for x in embedding] if embedding else []
    fn = _core_fn("plan_forget_judge")
    if fn is not None:
        return json.loads(fn(text or "", json.dumps(emb) if emb else "null", json.dumps(ents)))
    return _py_plan_forget_judge(text or "", emb, ents)


def _py_resolve_forget_judge(plan: dict, verdicts: list) -> Optional[dict]:
    _check_plan("resolve_forget_judge", plan, False)
    if plan["kind"] == "decided":
        _check_verdicts("resolve_forget_judge", verdicts, 0)
        return plan.get("match")
    pairs = plan["pairs"]
    vs = _check_verdicts("resolve_forget_judge", verdicts, len(pairs))
    for p, v in zip(pairs, vs):
        if v in ("SAME", "SUBSET", "SUPERSET", "NEGATION"):
            return {"id": p["id"], "reason": FORGET_REASON_JUDGE, "cosine": p["cosine"]}
    if any(v is None for v in vs):
        return plan.get("fallback")
    return plan.get("unjudged")


def resolve_forget_judge(plan: dict, verdicts: Sequence[Optional[str]]) -> Optional[dict]:
    """Map the verdicts to ``None`` (store) or the blocking match ``{id,
    reason, cosine}``. Rules, in order: SAME, SUBSET, SUPERSET or NEGATION
    blocks (reason ``judge``, first such pair); else a pair without an answer
    uses ``plan["fallback"]``; else ``plan["unjudged"]``. UPDATE never blocks.
    Raises ``ValueError`` when ``verdicts`` does not have one entry per pair.
    """
    vs = list(verdicts or [])
    fn = _core_fn("resolve_forget_judge")
    if fn is not None:
        return json.loads(fn(json.dumps(plan), json.dumps(vs)))
    return _py_resolve_forget_judge(plan, vs)
