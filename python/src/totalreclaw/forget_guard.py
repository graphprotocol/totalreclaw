"""Keep auto-extraction from re-creating facts the user forgot (internal#605, #640).

``totalreclaw_forget`` writes an on-chain tombstone. Auto-extraction keeps
running afterwards (every N turns, on Hermes compaction, at session end) and
reads text that still restates the forgotten fact: the turn that first said
it, the forget turn itself, or an assistant answer built from the host's own
transcript search. The dedup context only holds active facts, so nothing told
the write path that the user deleted this, and the fact came back.

This module holds two pieces:

* :class:`ForgetLedger`: the facts the user explicitly forgot, kept on this
  machine in one file sealed under a key derived from the vault key
  (XChaCha20-Poly1305, the same cipher as the on-chain blobs). Nothing is
  stored in plaintext and nothing new goes on-chain.
* :func:`match_forgotten` / :func:`forget_release_ids` /
  :func:`is_forget_request`: the pure write-time checks. They call ``totalreclaw_core`` (``forget_guard`` module) when the
  installed core has them and otherwise run the Python port below, which
  ``tests/parity/fixtures/forget-guard-v1.json`` keeps byte-for-byte in step.

Resolution stays at write time and client-side. Recall never reads the ledger.

What clears an entry: an explicit ``totalreclaw_remember`` of the same fact
(the user wants it back), including a padded restatement (see
:func:`forget_release_ids`). Auto-extraction never clears it.
"""
from __future__ import annotations

import json
import logging
import math
import os
import re
import threading
import time
import unicodedata
from pathlib import Path
from typing import Any, Callable, Iterable, Optional, Sequence

from .fact_ids import to_payload_id
from .local_files import EntryFile, FileChanged, LockBusy, account_files, note_account_file

logger = logging.getLogger(__name__)

#: Minimum cosine for a ``subset`` match (the candidate adds no content word).
SUBSET_MIN_COSINE = 0.70
#: Minimum cosine for a ``superset`` match (the candidate keeps every content word).
SUPERSET_MIN_COSINE = 0.80
#: Minimum cosine for an ``anchor`` match (2+ shared names / products / places).
ANCHOR_MIN_COSINE = 0.80
#: Minimum cosine for a ``clause`` match (one clause states the forgotten fact).
CLAUSE_MIN_COSINE = 0.60
#: Minimum cosine for a ``paraphrase`` match (no shared content token).
PARAPHRASE_MIN_COSINE = 0.80
#: Minimum cosine for releasing an entry the remember text mentions.
RELEASE_MIN_COSINE = 0.60

#: Mirrors ``totalreclaw_core::forget_guard::CLAUSE_CONJUNCTIONS`` (whole words).
_CLAUSE_CONJUNCTIONS = frozenset(("and", "but", "so", "because", "while", "which", "who"))
#: Mirrors ``CLAUSE_PUNCTUATION``.
_CLAUSE_PUNCTUATION_RE = re.compile("[()\\[\\]{},;:.!?\u2014\u2013\n\r]")

#: Mirrors ``totalreclaw_core::forget_guard::RELATION_WORDS``. Keep sorted.
RELATION_WORDS = frozenset((
    "aunt", "aunts", "baby", "boss", "boyfriend", "brother", "brothers", "child",
    "children", "coach", "colleague", "colleagues", "cousin", "cousins", "coworker",
    "coworkers", "dad", "daughter", "daughters", "dentist", "doctor", "family", "father",
    "flatmate", "friend", "friends", "girlfriend", "grandfather", "grandma", "grandmother",
    "grandpa", "grandparent", "grandparents", "husband", "inlaw", "inlaws", "kid", "kids",
    "landlord", "laws", "manager", "mom", "mother", "mum", "neighbor", "neighbour",
    "nephew", "niece", "parent", "parents", "partner", "roommate", "sister", "sisters",
    "son", "sons", "spouse", "teacher", "teammate", "teammates", "tenant", "therapist",
    "uncle", "wife",
))

#: Mirrors ``totalreclaw_core::forget_guard::STOPWORDS``. Keep sorted.
STOPWORDS = frozenset((
    "about", "again", "all", "also", "and", "any", "anymore", "are", "asked",
    "assistant", "been", "being", "but", "called", "can", "considered",
    "could", "currently", "delete", "deleted", "did", "does", "doing", "done",
    "erase", "erased", "for", "forget", "forgot", "forgotten", "from", "had",
    "has", "have", "her", "him", "his", "into", "its", "just", "know", "knows",
    "like", "liked", "likes", "longer", "memories", "memory", "mentioned",
    "more", "most", "named", "not", "noted", "now", "only", "onto", "our",
    "outdated", "over", "prefer", "preferred", "prefers", "previously",
    "really", "record", "records", "remember", "remembered", "removal",
    "remove", "removed", "said", "same", "say", "says", "she", "should",
    "some", "still", "store", "stored", "such", "than", "that", "the", "their",
    "them", "then", "there", "these", "they", "think", "thinks", "this",
    "those", "today", "told", "too", "use", "used", "user", "users", "uses",
    "using", "very", "want", "wanted", "wants", "was", "were", "what", "when",
    "where", "which", "who", "will", "with", "would", "you", "your",
))

#: Mirrors ``totalreclaw_core::forget_guard::FORGET_REQUEST_PATTERNS``.
_FORGET_REQUEST_PATTERNS = (
    r"\b(?:asked|asks|ask|wants|wanted|want|requested|requests|request|told|tells|instructed|chose|decided)\b[^.;]{0,40}?\bto\s+(?:forget|unlearn)\b",
    r"\b(?:forget|forgot|forgotten|delete|deleted|remove|removed|erase|erased|purge|purged|purging|wipe|wiped|wiping|drop|dropped|clear|cleared)\b[^.;]{0,60}?\bfrom\s+(?:the\s+|your\s+|my\s+|its\s+|their\s+)?(?:memory|memories|vault|records)\b",
    r"\b(?:that|this|the)\s+(?:memory|memories|record|entry|fact)\b[^.;]{0,40}?\b(?:forgotten|deleted|removed|erased|purged|wiped)\b",
    r"\b(?:no\s+longer)\s+wants?\b[^.;]{0,40}?\b(?:remembered|stored|saved|kept\s+in\s+memory|(?:the|that|this|their|his|her|my|your)\s+(?:[\w'’-]+\s+){0,3}?memory\s+kept)\b",
    r"\b(?:doesn['’]?t|does\s+not|don['’]?t|do\s+not)\s+wants?\s+(?:(?:this|that|it|them|those|these)\b[^.;]{0,30}?\b(?:remembered|stored|saved|kept\s+in\s+memory)\b|(?:the|that|this|their|his|her|my|your)\s+(?:[\w'’-]+\s+){0,3}?memory\s+kept\b)",
)
_FORGET_REQUEST_RES = tuple(re.compile(p, re.IGNORECASE) for p in _FORGET_REQUEST_PATTERNS)
#: Mirrors ``forget_guard::WISH_PATTERN`` and ``KINDS``.
_WISH_RE = re.compile(
    r"\b(?:doesn['’]?t|does\s+not|don['’]?t|do\s+not)\s+wants?\s+((?:[\w'’-]+\s+){1,8}?)(?:remembered|stored|saved|kept\s+in\s+memory)\b"
)
_KINDS = frozenset(("data", "information", "info", "details", "passwords", "credentials", "keys", "topics"))


def _refused_wish(folded: str) -> bool:
    """A wish that something is not stored, when it is not about a kind of
    information."""
    for found in _WISH_RE.finditer(folded):
        words = found.group(1).split()
        if words[0] != "to" and not _KINDS.intersection(words):
            return True
    return False
#: "requested deletion of X" counts only when the same sentence names a memory.
_REMOVAL_RE = re.compile(
    r"\b(?:asked|requested|wants|wanted)\b[^.;]{0,30}?\b(?:removal|deletion|erasure)\s+of\b",
    re.IGNORECASE,
)
_REMOVAL_MEMORY_WORD_RE = re.compile(
    r"\b(?:memory|memories|record|records|entry|entries|fact|facts|vault|remembered|stored\s+(?:information|in\s+memory))\b",
    re.IGNORECASE,
)


def _core():
    try:
        import totalreclaw_core
    except ImportError:  # pragma: no cover - core is a hard dependency
        return None
    return totalreclaw_core


# ---------------------------------------------------------------------------
# Pure checks (Python port of totalreclaw_core::forget_guard)
# ---------------------------------------------------------------------------


def _fold(text: str) -> str:
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(c for c in decomposed if not unicodedata.category(c).startswith("M")).lower()


def _normalize_text(text: str) -> str:
    core = _core()
    fn = getattr(core, "normalize_text", None) if core else None
    if fn is not None:
        return fn(text)
    return " ".join(unicodedata.normalize("NFC", text).lower().split())


def _tokens_and_anchors(text: str) -> tuple[set[str], set[str]]:
    stripped = "".join(
        c for c in unicodedata.normalize("NFKD", text) if not unicodedata.category(c).startswith("M")
    )
    tokens: set[str] = set()
    anchors: set[str] = set()
    cur: list[str] = []
    for c in stripped + " ":
        if c.isalnum():
            cur.append(c)
            continue
        if cur:
            word = "".join(cur)
            cur = []
            lower = word.lower()
            if len(lower) < 3 or lower in STOPWORDS:
                continue
            if word[0].isupper() or any(ch.isnumeric() for ch in word):
                anchors.add(lower)
            tokens.add(lower)
    return tokens, anchors


def guard_tokens(text: str) -> list[str]:
    """Content tokens of *text*, sorted and unique (see the core module docs)."""
    return sorted(_tokens_and_anchors(text)[0])


def guard_anchors(text: str) -> list[str]:
    """Anchor tokens of *text*: content tokens whose word starts with a
    capital letter or contains a digit. Sorted and unique."""
    return sorted(_tokens_and_anchors(text)[1])


def _cosine(a: Sequence[float], b: Sequence[float]) -> Optional[float]:
    if not a or len(a) != len(b):
        return None
    dot = na = nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    denom = math.sqrt(na) * math.sqrt(nb)
    return None if denom == 0.0 else dot / denom


def _candidate_clauses(text: str) -> list[tuple[set[str], int]]:
    """Clauses of *text* as ``(content tokens, word count)``.

    Mirrors ``candidate_clauses`` in the core module. A clause is the stretch
    between ``( ) [ ] { } , ; : . ! ? - -`` (the last two are the em and en
    dash), the literal `` - `` (space, hyphen, space) and the whole words
    ``and but so because while which who`` (case-insensitive). The word count
    is the number of words the tokenizer sees (NFKD, combining marks dropped,
    split on non-alphanumerics), before stopword and length filtering.
    """
    out: list[tuple[set[str], int]] = []
    for part in text.split(" - "):
        for seg in _CLAUSE_PUNCTUATION_RE.split(part):
            stripped = "".join(
                c for c in unicodedata.normalize("NFKD", seg) if not unicodedata.category(c).startswith("M")
            )
            words: list[str] = []
            cur: list[str] = []
            for c in stripped + " ":
                if c.isalnum():
                    cur.append(c)
                    continue
                if not cur:
                    continue
                w = "".join(cur)
                cur = []
                if w.lower() in _CLAUSE_CONJUNCTIONS:
                    _flush_clause(words, out)
                else:
                    words.append(w)
            _flush_clause(words, out)
    return out


def _flush_clause(words: list[str], out: list[tuple[set[str], int]]) -> None:
    if words:
        tokens = _tokens_and_anchors(" ".join(words))[0]
        if tokens:
            out.append((tokens, len(words)))
        words.clear()


def _adds_relation_word(base: set, cand: set) -> bool:
    """True when *cand* has a relation word that *base* lacks."""
    return any(t not in base and t in RELATION_WORDS for t in cand)


def _py_match_forgotten(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> Optional[dict]:
    if not text or not text.strip() or not entries:
        return None
    norm = _normalize_text(text)
    cand, cand_anchors = _tokens_and_anchors(text)
    clauses = _candidate_clauses(text)
    for entry in entries:
        etext = entry.get("text") or ""
        eemb = entry.get("embedding")
        cos = _cosine(embedding, eemb) if embedding and eemb else None
        if etext.strip() and _normalize_text(etext) == norm:
            return {"id": entry.get("id", ""), "reason": "exact", "cosine": cos}
        if cos is None:
            continue
        ent, anchors = _tokens_and_anchors(etext)
        if not ent or not cand:
            continue
        adds_rel = _adds_relation_word(ent, cand)
        if not (ent & cand):
            # No shared content word: only a pure-semantic paraphrase can match
            # (see the Rust module docs for the three exclusions).
            if not anchors and not cand_anchors and not adds_rel and len(ent) != len(cand) and cos >= PARAPHRASE_MIN_COSINE:
                return {"id": entry.get("id", ""), "reason": "paraphrase", "cosine": cos}
            continue
        if cand <= ent and cos >= SUBSET_MIN_COSINE:
            return {"id": entry.get("id", ""), "reason": "subset", "cosine": cos}
        if not adds_rel and ent <= cand and cos >= SUPERSET_MIN_COSINE:
            return {"id": entry.get("id", ""), "reason": "superset", "cosine": cos}
        shared = len(anchors & cand)
        if not adds_rel and len(anchors) >= 2 and shared >= 2 and shared * 2 >= len(anchors) and cos >= ANCHOR_MIN_COSINE:
            return {"id": entry.get("id", ""), "reason": "anchor", "cosine": cos}
        if cos >= CLAUSE_MIN_COSINE and any(toks == ent and words > len(ent) for toks, words in clauses):
            return {"id": entry.get("id", ""), "reason": "clause", "cosine": cos}
    return None


def _py_forget_release_ids(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> list[str]:
    if not text or not text.strip() or not entries:
        return []
    cand = set(guard_tokens(text))
    ids: list[str] = []
    for entry in entries:
        m = _py_match_forgotten(text, embedding, [entry])
        # A paraphrase match does not release (see the Rust ``forget_release_ids``).
        if m is not None and m["reason"] != "paraphrase":
            ids.append(entry.get("id", ""))
            continue
        eemb = entry.get("embedding")
        cos = _cosine(embedding, eemb) if embedding and eemb else None
        ent = set(guard_tokens(entry.get("text") or ""))
        if cos is not None and ent and ent <= cand and cos >= RELEASE_MIN_COSINE:
            ids.append(entry.get("id", ""))
    return ids


def match_forgotten(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> Optional[dict]:
    """Return ``{"id", "reason", "cosine"}`` for the first forgotten entry that
    *text* restates, or ``None``.

    *entries* are ``{"id", "text", "embedding"?}`` dicts. Uses the core binding
    when available, else the Python port.
    """
    if not entries:
        return None
    core = _core()
    fn = getattr(core, "match_forgotten", None) if core else None
    if fn is not None:
        try:
            emb_json = json.dumps(list(embedding)) if embedding else "null"
            out = fn(text or "", emb_json, json.dumps(list(entries)))
            return json.loads(out)
        except Exception as e:  # pragma: no cover - defensive; fall back
            logger.debug("core match_forgotten failed, using Python port: %s", e)
    return _py_match_forgotten(text, embedding, entries)


#: Sentence ends (``. ! ? ;`` then whitespace) and the spaced em dash.
_UNIT_SPLIT_RE = re.compile(r"(?<=[.!?;])\s+|\s+\u2014\s+")
#: Most sentence units :func:`check_units` returns.
MAX_CHECK_UNITS = 4


#: Words (lowercase, with the dot) after which a sentence split is not a split.
_ABBREVIATIONS = frozenset((
    "dr.", "mr.", "mrs.", "ms.", "st.", "prof.", "sr.", "jr.", "vs.",
    "p.m.", "a.m.", "e.g.", "i.e.",
))


def _ends_in_abbreviation(part: str) -> bool:
    """True when *part* ends in a common abbreviation or a single capital
    letter and a dot (an initial)."""
    words = part.split()
    if not words:
        return False
    last = words[-1]
    return last.lower() in _ABBREVIATIONS or re.fullmatch(r"[A-Z]\.", last) is not None


def _merge_abbreviations(pieces: Sequence[str]) -> list[str]:
    """Merge a fragment that ends mid-abbreviation or on an initial ("Dr.",
    "p.m.", "J.") into the next piece, so "We met Dr. Smith at 5 p.m.
    yesterday." stays one unit and does not eat the unit cap."""
    merged: list[str] = []
    carry = ""
    for part in pieces:
        part = part.strip()
        if not part:
            continue
        part = f"{carry} {part}".strip() if carry else part
        carry = part if _ends_in_abbreviation(part) else ""
        if not carry:
            merged.append(part)
    if carry:
        merged.append(carry)
    return merged


def check_units(text: str) -> list[str]:
    """Sentence units of a compound *text* for the forget check (internal#833).

    A padded restatement ("User doesn't eat meat. At their usual Indian
    restaurant near Bolhao ...") dilutes the whole-text cosine and brings
    anchors that switch the paraphrase rule off, so one sentence is checked on
    its own. Splits on sentence ends (``. ! ? ;`` followed by whitespace or the
    end of the text) and on `` \u2014 ``. Units without a content token are
    dropped. Returns ``[]`` unless at least 2 units remain, and at most
    ``MAX_CHECK_UNITS`` (the first ones). Pure Python; the core matcher is not
    involved.
    """
    if not isinstance(text, str) or not text.strip():
        return []
    merged = _merge_abbreviations(_UNIT_SPLIT_RE.split(text.strip()))
    units = [p for p in merged if _tokens_and_anchors(p)[0]]
    if len(units) < 2:
        return []
    return units[:MAX_CHECK_UNITS]


#: Where a sentence splits into parts for :func:`check_parts`.
_PART_SPLIT_RE = re.compile(
    r"(?<=[.!?;])\s+|\s+\u2014\s+|,\s+"
    r"|\s+(?=(?:and|but|while|because|after|before|since|so|which|who|when)\s)",
    re.IGNORECASE,
)
#: Joining words at the start of a part.
_PART_LEAD_RE = re.compile(
    r"^(?:(?:and|but|while|because|after|before|since|so|which|who|when)\s+)+", re.IGNORECASE
)
#: Most parts :func:`check_parts` returns.
MAX_CHECK_PARTS = 8


def check_parts(text: str) -> list[str]:
    """Parts of a sentence, only to find which forgotten facts *text* is close to.

    One long sentence can restate a forgotten fact and add something else
    ("User starts the day with a flat white and was comparing coffee prices"):
    the rest lowers the cosine of the whole text below the judge's floor. A part
    is a search key, never a verdict: the judge reads the whole text. A part that
    lost its subject gets "User" back ("and does not eat meat"). Parts with fewer
    than 2 content tokens are dropped. Returns ``[]`` unless *text* splits, and
    at most ``MAX_CHECK_PARTS`` (the first ones). The joining words are English;
    other languages split at commas and sentence ends only.
    """
    if not isinstance(text, str) or not text.strip():
        return []
    pieces = _merge_abbreviations(_PART_SPLIT_RE.split(text.strip()))
    if len(pieces) < 2:
        return []
    parts = []
    for piece in pieces:
        part = _PART_LEAD_RE.sub("", piece)
        if len(_tokens_and_anchors(part)[0]) < 2:
            continue
        parts.append(part if re.match(r"(?:the )?user\b", part, re.IGNORECASE) else f"User {part}")
    return parts[:MAX_CHECK_PARTS]


def match_forgotten_units(
    text: str,
    embedding: Optional[Sequence[float]],
    entries: Sequence[dict],
    embed_fn: Callable[[str], Optional[Sequence[float]]],
) -> Optional[dict]:
    """:func:`match_forgotten` on the whole *text*, then on each sentence unit.

    The whole text is checked first. Only when it does not match (and *entries*
    is not empty) are the units embedded, lazily, with *embed_fn*. A unit match
    comes back as ``{"id", "reason", "cosine", "unit": True}``. An *embed_fn*
    failure makes that unit checkable by text only (no embedding).
    """
    if not entries:
        return None
    match = match_forgotten(text, embedding, entries)
    if match:
        return match
    for unit in check_units(text):
        try:
            unit_emb = embed_fn(unit)
        except Exception as e:  # noqa: BLE001 - a unit check never raises
            logger.debug("forget unit embed failed: %s", type(e).__name__)
            unit_emb = None
        m = match_forgotten(unit, unit_emb, entries)
        if m:
            return {**m, "unit": True}
    return None


def forget_release_ids(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> list[str]:
    """Ids of the forgotten *entries* an explicit remember of *text* releases.

    An entry is released when :func:`match_forgotten` matches it (any reason,
    including ``clause``), or when *text* mentions it: every content token of
    the entry is in *text* and the cosine is >= ``RELEASE_MIN_COSINE``. Without
    an embedding (the text's or the entry's) only an ``exact`` match releases.
    Uses the core binding when available, else the Python port.
    """
    if not entries:
        return []
    core = _core()
    fn = getattr(core, "forget_release_ids", None) if core else None
    if fn is not None:
        try:
            emb_json = json.dumps(list(embedding)) if embedding else "null"
            out = fn(text or "", emb_json, json.dumps(list(entries)))
            return [str(i) for i in json.loads(out)]
        except Exception as e:  # pragma: no cover - defensive; fall back
            logger.debug("core forget_release_ids failed, using Python port: %s", e)
    return _py_forget_release_ids(text, embedding, entries)


def is_forget_request(text: str) -> bool:
    """True when *text* is a note about deleting a memory ("User asked to
    forget that ...") rather than a fact about the user."""
    if not isinstance(text, str) or not text.strip():
        return False
    core = _core()
    fn = getattr(core, "is_forget_request", None) if core else None
    if fn is not None:
        try:
            return bool(fn(text))
        except Exception as e:  # pragma: no cover - defensive; fall back
            logger.debug("core is_forget_request failed, using Python port: %s", e)
    folded = _fold(text)
    return any(r.search(folded) for r in _FORGET_REQUEST_RES) or _refused_wish(folded) or any(
        _REMOVAL_RE.search(s) and _REMOVAL_MEMORY_WORD_RE.search(s)
        for s in re.split(r"[.;!?\n]", folded)
    )


# ---------------------------------------------------------------------------
# Encrypted ledger
# ---------------------------------------------------------------------------


#: Also the OpenClaw plugin's limit: both use the same file (client-consistency).
FORGET_LIST_MAX_ENTRIES = 500


def _state_dir() -> Path:
    override = os.environ.get("TOTALRECLAW_STATE_DIR")
    return Path(override) if override else Path.home() / ".totalreclaw"


def _whole(text: Any) -> Any:
    """*text* with half a surrogate pair replaced by U+FFFD, as core does: it
    cannot be written."""
    if not isinstance(text, str):
        return text
    return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")


def _readable(entry: dict) -> dict:
    """*entry* as core can read it. One field core cannot read makes it refuse
    the whole list, and no entry would be checked: such a field is emptied, so
    that entry is skipped alone."""
    text, embedding = entry.get("text"), entry.get("embedding")
    out = {**entry, "id": str(entry.get("id") or ""), "text": _whole(text) if isinstance(text, str) else ""}
    out.pop("embedding", None)
    if isinstance(embedding, list) and all(
        type(x) in (int, float) and -1e6 < x < 1e6 for x in embedding  # no NaN, no Infinity
    ):
        out["embedding"] = embedding
    return out


def _with_time(entry: dict) -> dict:
    """An old entry whose ``at`` is not a number gets the time of the import."""
    entry = _readable(entry)
    at = entry.get("at")
    if isinstance(at, (int, float)) and not isinstance(at, bool):
        return entry
    return {**entry, "at": int(time.time())}


#: Changes that could not be written, per ledger file: id -> entry, or ``None``
#: for a released one. They count in every check of this process.
_UNWRITTEN: dict[str, dict[str, Optional[dict]]] = {}
_UNWRITTEN_LOCK = threading.Lock()


def account_unwritten(account: str) -> bool:
    """True while a forget or release of *account* is held in memory only."""
    with _UNWRITTEN_LOCK:
        return any(_UNWRITTEN.get(path) for path in account_files(account))


def drop_account(account: str) -> None:
    with _UNWRITTEN_LOCK:
        for path in account_files(account):
            _UNWRITTEN.pop(path, None)


#: Reads of a list another program keeps changing before the write waits.
_SAVE_TRIES = 5


class ForgetLedger:
    """Facts the user explicitly forgot, encrypted at rest on this machine.

    One file per account: ``<state_dir>/forget-ledger-<eoa>.sealed`` (the EOA
    address is public, lowercase). It is a sealed local file (core
    ``seal_local_file``, role ``forget-ledger``, #945) holding
    ``{"v": 1, "entries": [{"id", "text", "embedding", "at"}]}``. The older
    ``forgotten-<eoa>.enc`` is imported whenever it appears. The decrypted list
    lives only in process memory.

    A file that does not open is never overwritten and never silently read as
    empty: it is kept (renamed aside, or left as it is when a newer version
    wrote it), :attr:`unreadable` turns true and every check logs a WARNING.
    Writes are not stopped by it, so a damaged ledger does not stop all saving.
    A failed write is logged, never raised.
    """

    VERSION = 1
    MAX_ENTRIES = FORGET_LIST_MAX_ENTRIES

    def __init__(
        self, path: Path, encryption_key: bytes, owner: Optional[str] = None,
        legacy_path: Optional[Path] = None,
    ) -> None:
        self._file = EntryFile(
            Path(path), Path(legacy_path or path), encryption_key, "forget-ledger", owner,
            identity=lambda e: str(self._payload_id(e.get("id"))), order=lambda e: e.get("at") or 0,
            repair=_with_time,
        )
        self._entries: Optional[list[dict]] = None
        self._stamp: Optional[tuple] = None
        self._account: Optional[str] = None

    def set_account(self, account: Optional[str]) -> None:
        """Smart Account of this vault: entry ids are read as payload ids."""
        if account:
            note_account_file(account, self._file.path)
        if account != self._account:
            self._account = account
            self._entries = None

    def _payload_id(self, fact_id: str) -> str:
        if not self._account or not isinstance(fact_id, str):
            return fact_id
        try:
            return to_payload_id(self._account, fact_id)
        except (ValueError, RuntimeError):  # unusual id, or a core without V2 ids
            return fact_id

    @classmethod
    def for_owner(
        cls, owner: str, encryption_key: bytes, state_dir: Optional[Path] = None
    ) -> "ForgetLedger":
        name = re.sub(r"[^0-9a-z]", "", (owner or "default").lower()) or "default"
        directory = state_dir or _state_dir()
        return cls(
            directory / f"forget-ledger-{name}.sealed", encryption_key, owner,
            legacy_path=directory / f"forgotten-{name}.enc",
        )

    @property
    def path(self) -> Path:
        return self._file.path

    @property
    def unreadable(self) -> bool:
        """True when some forgotten facts cannot be read from disk."""
        return self._file.unreadable

    # -- persistence --------------------------------------------------------

    @property
    def unsaved(self) -> bool:
        """True when a forget or release is held in memory only."""
        return bool(_UNWRITTEN.get(str(self._file.path)))

    def _keep(self, changes: dict[str, Optional[dict]]) -> None:
        with _UNWRITTEN_LOCK:
            kept = _UNWRITTEN.setdefault(str(self._file.path), {})
            kept.update(changes)
            for fact_id in list(kept)[: max(len(kept) - self.MAX_ENTRIES, 0)]:  # the oldest
                kept.pop(fact_id, None)

    def _with_unwritten(self, entries: list[dict]) -> list[dict]:
        with _UNWRITTEN_LOCK:
            changes = dict(_UNWRITTEN.get(str(self._file.path)) or {})
        if not changes:
            return entries
        return [e for e in entries if e.get("id") not in changes] + [e for e in changes.values() if e]

    def _flush(self) -> None:
        if not self.unsaved:
            return
        try:
            with self._file.lock():
                self._save()
        except LockBusy:
            pass

    def _load(self) -> list[dict]:
        return self._with_unwritten(self._load_stored())

    def _load_stored(self) -> list[dict]:
        try:
            stamp = self._file.stamp()
        except OSError as e:
            logger.warning("forget ledger: cannot read (%s)", type(e).__name__)
            return self._entries or []
        if self._entries is None or self._stamp != stamp or self._file.blocked:
            # A blocked ledger is loaded again even with no file, which clears it.
            entries = [
                _readable({**e, "id": self._payload_id(e["id"])})
                for e in (self._file.load() if any(stamp) or self._file.blocked else []) if e.get("id")
            ]
            try:
                if self._file.stamp() != stamp:
                    stamp = None  # changed during the read (or an import): read again next time
            except OSError:
                stamp = None
            if self._file.blocked:
                # Read again at the next call; keep what was read before.
                stamp = None
                entries = entries or self._entries or [
                    _readable({**e, "id": self._payload_id(e["id"])}) for e in self._file.peek() if e.get("id")
                ]
            self._entries, self._stamp = entries, stamp
        if self.unreadable:
            logger.warning(
                "forget ledger: part of it cannot be read; forgotten facts in that part are not "
                "checked. The unreadable file is kept in the state directory."
            )
        return self._entries

    def _save(self) -> bool:
        """Write the list as loaded now, with what waits in memory.

        The MCP server and the plugin write the same file without this lock.
        Right before the rename the file is compared with what was read, and
        when it changed the list is read again (#934)."""
        try:
            for _ in range(_SAVE_TRIES):
                try:
                    seen = self._file.snapshot()
                except OSError:
                    seen = b""  # the load below marks the file as unreadable
                entries = self._load()
                if len(entries) > self.MAX_ENTRIES:  # also a longer list of another client
                    logger.warning(
                        "forget ledger: the list is full; dropping the %d oldest entries",
                        len(entries) - self.MAX_ENTRIES,
                    )
                entries = entries[-self.MAX_ENTRIES:]
                changes = _UNWRITTEN.get(str(self._file.path)) or {}
                with _UNWRITTEN_LOCK:
                    included = dict(changes)  # the ones *entries* was built with
                try:
                    self._file.save(entries, keep_empty=True, unchanged=lambda: self._file.snapshot() == seen)
                except FileChanged:
                    continue
                self._entries = entries
                # The next read looks at the file again: it may be another's already.
                self._stamp = None
                ids = {e.get("id") for e in entries}
                with _UNWRITTEN_LOCK:
                    for fact_id, entry in included.items():
                        if (fact_id in ids) == (entry is not None) and changes.get(fact_id) is entry:
                            changes.pop(fact_id, None)
                return True
            logger.warning("forget ledger: the file keeps changing; written at a later call")
        except OSError as e:
            logger.warning("forget ledger: cannot write (%s)", type(e).__name__)
        return False

    # -- API ----------------------------------------------------------------

    def entries(self) -> list[dict]:
        self._flush()
        return list(self._load())

    def __len__(self) -> int:
        return len(self._load())

    def record(self, fact_id: str, text: str, embedding: Optional[Sequence[float]] = None) -> bool:
        """Remember that the user forgot *fact_id* (whose content is *text*).
        ``False`` when the entry could not be written; it then counts in this
        process and is written at a later call."""
        if not fact_id or not text or not text.strip():
            return False
        entry: dict[str, Any] = {"id": fact_id, "text": _whole(text), "at": int(time.time())}
        if embedding:
            entry["embedding"] = [round(float(x), 6) for x in embedding]
        entry = _readable(entry)
        # In memory first: a check in another thread must know it while this one
        # waits for the lock. A successful write takes it out again.
        self._keep({fact_id: entry})
        try:
            with self._file.lock():
                return self._save()
        except LockBusy as e:
            logger.warning("forget ledger: %s; entry not recorded yet", e)
            return False

    def asked_about(self, ids: Iterable[str]) -> None:
        """The user was just asked whether to store these again. Their time is
        now: the conversation that asked is one that is about them, also after a
        restart. An entry released meanwhile stays released."""
        wanted = {i for i in ids if i}
        try:
            with self._file.lock():
                now = int(time.time())
                again = {e["id"]: {**e, "at": now} for e in self._load() if e.get("id") in wanted}
                if again:
                    self._keep(again)
                    self._save()
        except LockBusy as e:
            logger.warning("forget ledger: %s; the time of the question is not noted", e)

    def match(self, text: str, embedding: Optional[Sequence[float]] = None) -> Optional[dict]:
        """The forgotten entry *text* restates, or ``None``."""
        self._flush()
        entries = self._load()
        if not entries:
            return None
        return match_forgotten(_whole(text), embedding, entries)

    def _drop(self, select: Callable[[list[dict]], set]) -> tuple[int, int]:
        """Drop the entries whose ids *select* returns: ``(dropped, total)``.
        A drop that cannot be written counts in this process and is written at
        a later call."""
        self._flush()

        def pick(entries: list[dict]) -> tuple[list[dict], list[dict], set]:
            gone = select(entries) if entries else set()
            kept = [e for e in entries if e.get("id") not in gone]
            return entries, kept, gone

        try:
            with self._file.lock():
                entries, kept, gone = pick(self._load())
                if len(kept) != len(entries):
                    self._keep(dict.fromkeys(gone))
                    self._save()
        except LockBusy as e:
            logger.warning("forget ledger: %s; release not written yet", e)
            entries, kept, gone = pick(self._load())
            self._keep(dict.fromkeys(gone))
        return len(entries) - len(kept), len(entries)

    def release_counts(self, text: str, embedding: Optional[Sequence[float]] = None) -> tuple[int, int]:
        """Drop every entry an explicit remember of *text* releases (it brings
        the fact back; see :func:`forget_release_ids`). Returns
        ``(dropped, total)``: how many entries were dropped and how many the
        ledger held before."""
        return self._drop(lambda entries: set(forget_release_ids(text, embedding, entries)))

    def release(self, text: str, embedding: Optional[Sequence[float]] = None) -> int:
        """Like :meth:`release_counts`, returning only how many entries were
        dropped."""
        return self.release_counts(text, embedding)[0]

    def release_ids(self, ids: Iterable[str]) -> int:
        """Drop the entries with these ids (the user confirmed a restatement
        that matched them, internal#833). Returns how many were dropped."""
        wanted = {i for i in ids if i}
        if not wanted:
            return 0
        return self._drop(lambda entries: wanted)[0]
