"""Confirmation step for an explicit remember that restates a forgotten fact
(internal#715).

The forget ledger already keeps auto-extraction from re-creating a fact the
user asked to forget. An explicit ``totalreclaw_remember`` is the agent's own
call, so the agent can bring a forgotten fact back without the user knowing.
When the text restates a ledger entry, the tool stores nothing and returns
``confirmation_required`` with a ``confirm_token``. The agent must ask the
user, and the write goes through only on a re-call with the same text and the
token, in a later turn (same token store and turn rule as the sensitive-data
confirmation, see :mod:`totalreclaw.pii`).
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, Callable, Optional, Sequence

from .forget_guard import ForgetLedger, check_units, match_forgotten_units
from .pii import Answers, confirmations, refuses_questions

logger = logging.getLogger(__name__)

#: Token category for this confirmation.
CATEGORY = "restates_forgotten"

#: Most forgotten facts one question releases.
MAX_NAMED = 3
MESSAGE = (
    "This memory was not stored yet. This restates something you asked me to forget. "
    "Store it anyway?"
)
#: When there are too many to name: say how many there are.
MANY_MESSAGE = (
    "This memory was not stored yet. This restates {total} things you asked me to forget, and only one is listed. "
    "Store it anyway?"
)
NEXT_STEP = (
    "Relay message to the user and wait for their answer. Only if they confirm "
    "in a later message, call totalreclaw_remember again with the same text "
    "and this confirm_token."
)


#: Its own question: a yes to it answers nothing else.
REQUEST_CATEGORY = "forget_request"

#: Why a text that reads as a forget request was not stored, and the way on.
REQUEST_REASON = (
    "This reads as a request to forget something, so nothing was stored. To forget "
    "a memory, call totalreclaw_forget. If it is a fact about the user, tell them "
    "and ask whether to save it anyway."
)


def request_notice(
    text: str, confirm_token: Optional[str] = None, conversation_id: Optional[str] = None,
    answers: Optional[Answers] = None,
) -> Optional[dict]:
    """``None`` when the user confirmed that *text*, which reads as a forget
    request, is a memory to keep; else the refusal. Same token and turn rule as
    :func:`forgotten_notice`."""
    notice = {"stored": False, "skipped": "forget_note", "reason": REQUEST_REASON}
    if refuses_questions():
        return {
            **notice, "refused": REQUEST_CATEGORY,
            "message": (
                "Nothing was stored: this reads as a request to forget something. "
                "To forget a memory, use the forget tool."
            ),
        }
    try:
        if answers is None:
            answers = Answers(confirm_token, conversation_id)
        if answers.redeem(confirmations, REQUEST_CATEGORY, text) is None:
            return None
        notice["confirm_token"] = confirmations.issue(REQUEST_CATEGORY, text, conversation_id)
        notice["next_step"] = NEXT_STEP
    except Exception as exc:  # noqa: BLE001 - fail closed
        logger.warning("forgotten confirm: confirmation store error (%s)", type(exc).__name__)
    return notice


#: Most LLM calls the judge may make for one explicit remember (whole text + one unit).
JUDGE_MAX_CALLS = 2


async def _judged_match(
    text: str,
    embedding: Optional[Sequence[float]],
    entries: Sequence[dict],
    embed_fn: Callable[[str], Optional[Sequence[float]]],
    llm_config: Any,
) -> Optional[dict]:
    """Judge the whole *text*, then each sentence unit, against the ledger
    *entries* (internal#833). Fresh budget, at most ``JUDGE_MAX_CALLS`` LLM
    calls. Fails open: any error is no match."""
    from .agent.same_fact_judge_runner import JudgeBudget, judge_forget_decision

    units = check_units(text)
    # With units to check, the whole-text phase gets one call at most, so a
    # unit always has a slot (two related ledger entries would otherwise use
    # both calls on the whole text).
    whole_budget = JudgeBudget(max_calls=1 if units else JUDGE_MAX_CALLS)
    try:
        m = await judge_forget_decision(llm_config, text, embedding, entries, whole_budget)
    except Exception as exc:  # noqa: BLE001 - fail open
        logger.debug("forgotten confirm: judge failed: %s", type(exc).__name__)
        return None
    # A deletion note is not a restatement the user must confirm.
    if m and m.get("id") and m.get("reason") != "forget_request":
        return {**m, "unit": False}
    unit_budget = JudgeBudget(max_calls=JUDGE_MAX_CALLS - whole_budget.calls)
    for unit in units:
        if unit_budget.calls >= unit_budget.max_calls:
            break
        try:
            unit_emb = embed_fn(unit)  # lazily: only while a call slot is left
        except Exception:  # noqa: BLE001
            unit_emb = None
        try:
            m = await judge_forget_decision(llm_config, unit, unit_emb, entries, unit_budget)
        except Exception as exc:  # noqa: BLE001 - fail open
            logger.debug("forgotten confirm: judge failed: %s", type(exc).__name__)
            return None
        if m and m.get("id") and m.get("reason") != "forget_request":
            return {**m, "unit": True}
    return None


async def forgotten_notice(
    client: Any,
    text: str,
    embedding: Optional[Sequence[float]],
    confirm_token: Optional[str] = None,
    conversation_id: Optional[str] = None,
    embed_fn: Optional[Callable[[str], Optional[Sequence[float]]]] = None,
    llm_config: Any = None,
    confirmed_ids: Optional[list] = None,
    note_of: Optional[str] = None,
    restates_id: Optional[str] = None,
    answers: Optional[Answers] = None,
) -> Optional[dict]:
    """``None`` when the write may proceed, else the confirmation-required
    tool result. Fails open when the ledger is absent or unreadable (the
    explicit path never blocked on it before).

    The rules run on the whole text and on each sentence unit (*embed_fn*
    embeds a unit). When the same-fact judge is on and the rules found nothing,
    the judge checks the whole text and the units too. When a valid
    *confirm_token* lets the write through, the matched entry id is appended
    to *confirmed_ids* so the caller can release it.
    """
    # ``note_of``: core found a note quoting that entry (#934); ask the same
    # question, and never report it as confirmed for release.
    # ``restates_id``: core found that entry's text in this one; it counts as
    # confirmed when the user says yes.
    found = note_of or restates_id
    match = {"id": found} if found else None
    if note_of:
        confirmed_ids = None
    try:
        ledger = getattr(client, "forget_ledger", None)
        if not isinstance(ledger, ForgetLedger):
            return None
        entries = ledger.entries()
        if not entries:
            return None
        raw_embed = embed_fn or (lambda _t: None)
        embedded: dict = {}

        def embed(piece: str) -> Optional[Sequence[float]]:
            # Once per line or unit, not once per ledger entry.
            if piece not in embedded:
                embedded[piece] = raw_embed(piece)
            return embedded[piece]

        match = match or match_forgotten_units(text, embedding, entries, embed)
        if not match and llm_config is not None:
            from .agent.same_fact_judge_runner import judge_enabled

            if judge_enabled():
                match = await _judged_match(text, embedding, entries, embed, llm_config)
    except Exception as exc:  # noqa: BLE001
        logger.debug("forgotten confirm: ledger match failed: %s", type(exc).__name__)
        return None
    if not match:
        return None
    if refuses_questions():
        logger.info("remember: restates a forgotten fact; refused")
        return {
            "stored": False,
            "refused": CATEGORY,
            "fact_id": match.get("id"),
            "message": (
                "Nothing was stored: this restates something you asked to be forgotten, "
                "and this service cannot ask you to confirm it."
            ),
        }
    named = [match.get("id")]
    total = 1  # forgotten texts this one restates
    try:
        # Every entry this text restates is named by the question, and the yes
        # releases exactly those: the token is bound to them.
        lines = [line for line in text.splitlines() if line.strip() and line != text]
        named = {match.get("id")} | {
            e.get("id") for e in entries
            if match_forgotten_units(text, embedding, [e], embed)
            or any(match_forgotten_units(line, None, [e], embed) for line in lines)
        }
        named = sorted(i for i in named if i)
        about = named
        total = len({e.get("text") for e in entries if e.get("id") in named})
        if len(named) > MAX_NAMED:  # too many to ask at once: only the one found
            named = [i for i in named if i == match.get("id")]
        if note_of is not None:  # a yes releases nothing: repeat no forgotten text
            named, total = [], 0
        bound = "\x00".join([text, str(total), *named])
        if answers is None:
            answers = Answers(confirm_token, conversation_id)
        if confirm_token:
            reason = answers.redeem(confirmations, CATEGORY, bound)
            if reason is None:
                if confirmed_ids is not None:
                    confirmed_ids.extend(named)
                logger.info("remember storing a forgotten fact's restatement after user confirmation")
                return None
            logger.info("remember: restates a forgotten fact; confirm_token refused (reason=%s)", reason)
        else:
            logger.info("remember: restates a forgotten fact; confirmation required")
        # This conversation is now about them: its summary leaves them out. In
        # a thread, because the list can wait for another process's lock.
        await asyncio.to_thread(ledger.asked_about, about)
        token: Optional[str] = confirmations.issue(CATEGORY, bound, conversation_id)
    except Exception as exc:  # noqa: BLE001 - fail closed: never store, never raise
        logger.warning("forgotten confirm: confirmation store error (%s)", type(exc).__name__)
        token = None
    notice = {
        "stored": False,
        "confirmation_required": CATEGORY,
        "fact_id": match.get("id"),
        # What the yes releases, so that the agent can say it to the user.
        "restates": [
            {"fact_id": e.get("id"), "text": e.get("text") or ""}
            for e in entries if e.get("id") in named
        ],
        "message": MESSAGE,
    }
    shown = len({r["text"] for r in notice["restates"]})
    if total > shown:
        notice["restates_total"] = total
        notice["message"] = MANY_MESSAGE.format(total=total)
    if token is not None:
        notice["confirm_token"] = token
        notice["next_step"] = NEXT_STEP
        if notice["restates"]:
            notice["next_step"] += " Name the texts in restates to the user."
    return notice
