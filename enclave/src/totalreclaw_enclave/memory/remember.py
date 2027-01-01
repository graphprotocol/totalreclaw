"""``totalreclaw_remember``: the order of the checks is that of the Hermes plugin.

``tests/parity/fixtures/remember-cases-v1.json`` is run against both. For each fact:
sensitive data, an instruction of the model to itself, the memory to replace,
what the user asked to forget, then, with the vault read, a duplicate or a close
pinned memory. What passes is sent, several facts in one operation. Questions are
refused (``refusals.py``).
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Final

from totalreclaw import explicit_save, forget_write
from totalreclaw.agent.write_quota import lookup_write_quota_details
from totalreclaw.client import batch_outcome_flags, per_fact_results
from totalreclaw.entity_extract import derive_entities_for_write
from totalreclaw.forget_guard import check_units
from totalreclaw.forgotten_confirm import forgotten_notice, request_notice
from totalreclaw.memory_types import normalize_to_v1_type
from totalreclaw.pii import screen_explicit
from totalreclaw.pin_confirm import confirm_or_notice
from totalreclaw.relay import RelayWriteQuotaExceeded
from totalreclaw.userop import UserOpAmbiguousError, pending_records
from totalreclaw.write_gate import check_store, decide_write, ledger_for, record_write

from totalreclaw_enclave.mcp.registry import ToolError
from totalreclaw_enclave.memory.answers import FAILED, NOT_FOUND, NOT_SENT, failure, own_id
from totalreclaw_enclave.memory.refusals import Refusals
from totalreclaw_enclave.memory.sessions import VaultSession

logger = logging.getLogger(__name__)

MAX_FACTS: Final = 10
DEFAULT_IMPORTANCE: Final = 8
# Hosts wait about a minute for an answer. Nothing new is begun after this.
BEGIN_WITHIN_S: Final = 35.0

Answer = dict[str, Any]


@dataclass(slots=True)
class _Write:
    """A fact that passed every check."""

    place: int
    text: str
    reasoning: str | None
    vector: list[float] | None
    fact_type: str
    scope: str
    importance: int
    entities: list[dict[str, Any]] | None
    forgets_seen: set[Any]
    replaces: str | None
    unread: bool
    also: Answer = field(default_factory=dict)

    def memory(self) -> Answer:
        return {
            "text": self.text,
            "embedding": self.vector,
            "importance": self.importance,
            "fact_type": self.fact_type,
            "entities": self.entities,
            "provenance": "user",
            "scope": self.scope,
            "reasoning": self.reasoning,
            "confidence": 1.0,
        }

    def checked(self) -> str:
        return f"{self.text}\n{self.reasoning}" if self.reasoning else self.text


async def remember(session: VaultSession, refusals: Refusals, facts: Sequence[Mapping[str, Any]]) -> Answer:
    answers: list[Answer | None] = [None] * len(facts)
    until = time.monotonic() + BEGIN_WITHIN_S
    async with session.writing():
        plain: list[_Write] = []
        for place, fact in enumerate(facts):
            if time.monotonic() >= until:
                break
            try:
                found = await _check(session, refusals, place, fact, plain)
                if isinstance(found, _Write) and found.replaces is not None:
                    found = await _replace(session, found)
            except ToolError as exc:
                found = {"stored": False, "error": str(exc)}
            except Exception as exc:
                found = {"stored": False, **await _explained(session, exc)}
            if isinstance(found, _Write):
                plain.append(found)
            else:
                answers[place] = found
        if plain:
            for write, answer in zip(plain, await _send(session, plain), strict=True):
                answers[write.place] = answer
    done = [
        answer or {"stored": False, "error": "Not done: this call took too long. Send this fact again."}
        for answer in answers
    ]
    return {"stored_count": sum(answer.get("stored") is True for answer in done), "results": done}


async def _explained(session: VaultSession, exc: Exception) -> Answer:
    if isinstance(exc, RelayWriteQuotaExceeded):
        await lookup_write_quota_details(exc, session.client)
    return failure(exc)


async def _check(
    session: VaultSession, refusals: Refusals, place: int, fact: Mapping[str, Any], earlier: list[_Write]
) -> _Write | Answer:
    client = session.client
    text = fact["text"].strip()
    reasoning = (fact.get("reasoning") or "").strip() or None
    checked = f"{text}\n{reasoning}" if reasoning else text
    if not text:
        return {"stored": False, "error": "The text is empty."}

    _result, notice = screen_explicit(text, False, None, reasoning=reasoning)
    if notice is not None:
        return refusals.answer(notice)
    if explicit_save.is_agent_self_directive(text):
        return {
            "stored": False,
            "error": "Nothing was stored: this is an instruction of the assistant to itself, not something the user said.",
        }

    replaces: str | None = None
    if fact.get("replaces"):
        replaces = await own_id(client, fact["replaces"])
        state = await client.get_fact_state(replaces)
        if not state.get("active"):
            return {"stored": False, "error": NOT_FOUND}
        if state.get("pinned"):
            notice = confirm_or_notice("replace", replaces, replaces)
            return refusals.answer(notice or {"refused": "pinned_replace"})

    vector = await session.embed(text)
    forgets = forget_write.ledger_entries(client)
    hit = forget_write.core_check(checked, None, forgets)
    decision = hit["decision"] if hit else None
    if decision == "request":
        notice = request_notice(checked)
    else:
        notice = await forgotten_notice(
            client,
            checked,
            vector,
            note_of=hit["id"] if hit and decision == "note" else None,
            restates_id=hit.get("id") if hit and decision == "restates" else None,
            embed_fn=(await _vectors(session, check_units(checked)) if forgets else {}).get,
        )
        if notice is None and reasoning and forgets:
            parts = await _vectors(session, [reasoning, *check_units(reasoning)])
            notice = await forgotten_notice(client, reasoning, parts[reasoning], embed_fn=parts.get)
    if notice is not None:
        return refusals.answer(notice)

    # First: a write that was lost must not hide a fact from the duplicate check.
    await client.settle_pending_writes(profile="interactive")
    if replaces is not None:
        repeated = await _repeated_replacement(session, replaces, text)
        if repeated is not None:
            return repeated

    force = fact.get("force") is True
    leave_out = [replaces] if replaces is not None else []
    unread: list[Any] = []
    mode = "exact_only" if force else "explicit"
    decided = await check_store(client, text, vector, mode=mode, exclude_ids=leave_out, unread=unread)
    near = decided
    if force and decided.action == "store":  # force is for a separate fact, not for a change of a pinned one
        near = await check_store(
            client,
            text,
            vector,
            mode="explicit",
            exclude_ids=leave_out,
            log_decision=False,
            pinned_only=True,  # a closer unpinned one must not hide it
        )
    if near.action == "confirm" and near.match is not None and near.match.pinned:
        notice = confirm_or_notice("remember", near.match.fact_id, near.match.fact_id)
        return refusals.answer(notice or {"refused": "pinned_remember"})
    if not (replaces is not None and decided.action == "skip"):  # a replacement always gets its own copy
        stopped = explicit_save.gate_answer(decided)
        if stopped is not None:
            return _with_memory_id(stopped)
    same = decide_write(
        text,
        vector,
        [{"id": str(w.place), "text": w.text, "embedding": w.vector} for w in earlier],
        mode=mode,
    )
    if same.action != "store" and same.match is not None:
        return {
            "stored": False,
            "error": f"Not stored: it says the same as fact {int(same.match.fact_id) + 1} of this call.",
        }

    return _Write(
        place=place,
        text=text,
        reasoning=reasoning,
        vector=vector,
        fact_type=normalize_to_v1_type(fact.get("type") or "claim"),
        scope=fact.get("scope") or "unspecified",
        importance=max(1, min(10, int(fact.get("importance") or DEFAULT_IMPORTANCE))),
        entities=derive_entities_for_write(text) or None,
        forgets_seen={entry.get("id") for entry in forgets},
        replaces=replaces,
        unread=bool(unread),
    )


async def _vectors(session: VaultSession, texts: Sequence[str]) -> dict[str, list[float] | None]:
    return {text: await session.embed(text) for text in texts}


def _with_memory_id(answer: Answer) -> Answer:
    return {("memory_id" if name == "fact_id" else name): value for name, value in answer.items()}


async def _repeated_replacement(session: VaultSession, replaces: str, text: str) -> Answer | None:
    """The call is a repeat: this process already wrote the new text for this old memory."""
    client, ledger = session.client, ledger_for(session.client)
    copy = ledger.copy_for([replaces], text)
    if copy is not None and await explicit_save.copy_is_gone(client, copy):
        ledger.drop_copy(copy)
        copy = None
    if copy is None:
        return None
    if not (await client.get_fact_state(copy)).get("active"):
        return {
            "stored": False,
            "unconfirmed": True,
            "memory_id": copy,
            "message": (
                "The new memory is not confirmed yet, and the old one was kept. When the new one shows up in "
                "totalreclaw_recall, make the same call again. " + explicit_save.MAY_NOT_BE_SAVED
            ),
        }
    answer: Answer = {"stored": False, "already_stored": True, "memory_id": copy}
    await explicit_save.forget_replaced(client, replaces, answer)
    return answer


async def _forgotten_meanwhile(session: VaultSession, write: _Write) -> bool:
    """The checks took time: a memory that was forgotten since then is not stored."""
    newer = [
        entry
        for entry in forget_write.ledger_entries(session.client)
        if entry.get("id") not in write.forgets_seen
    ]
    if not newer:
        return False
    return bool(await asyncio.to_thread(forget_write.write_hit, write.checked(), write.vector, newer))


WORDS_ONLY: Final = (
    "Stored, but compared with the existing memories by words only. A similar memory may exist."
)
FORGOTTEN_MEANWHILE: Final = {
    "stored": False,
    "error": "Nothing was stored: the user asked to forget this while it was being saved.",
}


def _stored(session: VaultSession, write: _Write, fact_id: str) -> Answer:
    record_write(session.client, fact_id, write.text, write.vector)
    answer: Answer = {"stored": True, "memory_id": fact_id, "type": write.fact_type, "scope": write.scope}
    if write.unread:
        answer["note"] = explicit_save.NOT_CHECKED
    elif write.vector is None:
        answer["note"] = WORDS_ONLY
    return answer


def _maybe_stored(session: VaultSession, write: _Write, fact_id: str | None, exc: Exception) -> Answer:
    """Sent, outcome open. Noted, so that a repeat is not written twice."""
    if fact_id:
        record_write(session.client, fact_id, write.text, write.vector)
    return {"stored": False, **failure(exc)}


async def _replace(session: VaultSession, write: _Write) -> Answer:
    """Store the new memory, and only when that is certain remove the old one."""
    client, replaces = session.client, write.replaces
    assert replaces is not None
    if await _forgotten_meanwhile(session, write):
        return dict(FORGOTTEN_MEANWHILE)
    ledger = ledger_for(client)
    try:
        fact_id = await client.remember(**write.memory(), confirm="executed", profile="interactive")
    except UserOpAmbiguousError as exc:
        for sent in exc.fact_ids:
            ledger.note_copy([replaces], write.text, sent)
        return {
            **_maybe_stored(session, write, exc.fact_ids[0] if exc.fact_ids else None, exc),
            "message": (
                "The new memory was sent but is not confirmed yet, and the old one was kept. When the new one "
                "shows up in totalreclaw_recall, make the same call again. " + explicit_save.MAY_NOT_BE_SAVED
            ),
        }
    answer = _stored(session, write, fact_id)
    ledger.note_copy([replaces], write.text, fact_id)
    await explicit_save.forget_replaced(client, replaces, answer)
    return answer


async def _send(session: VaultSession, writes: list[_Write]) -> list[Answer]:
    client = session.client
    answers: dict[int, Answer] = {}
    sending: list[_Write] = []
    for write in writes:
        if await _forgotten_meanwhile(session, write):
            answers[write.place] = dict(FORGOTTEN_MEANWHILE)
        else:
            sending.append(write)
    if len(sending) == 1:
        [write] = sending
        try:
            # Without a receipt in time the client library goes on with it, and sends it again if it was lost.
            fact_id = await client.remember(**write.memory(), confirm="receipt", profile="interactive")
            if any(fact_id in record.fact_ids for record in pending_records(session.vault_id)):
                raise UserOpAmbiguousError("no receipt yet", fact_ids=[fact_id])
            answers[write.place] = _stored(session, write, fact_id)
        except UserOpAmbiguousError as exc:
            answers[write.place] = _maybe_stored(session, write, next(iter(exc.fact_ids), None), exc)
        except Exception as exc:
            answers[write.place] = {"stored": False, **await _explained(session, exc)}
    elif sending:
        answers |= await _send_batch(session, sending)
    return [answers[write.place] for write in writes]


async def _send_batch(session: VaultSession, writes: list[_Write]) -> dict[int, Answer]:
    failed: Exception | None = None
    outcome: object
    try:
        outcome = await session.client.remember_batch(
            [write.memory() for write in writes], profile="interactive"
        )
    except Exception as exc:
        outcome = failed = exc
    unsent, open_writes = batch_outcome_flags(outcome)
    maybe = {
        position: fact_id
        for entry in open_writes
        for position, fact_id in zip(entry.get("indices") or [], entry.get("fact_ids") or [], strict=False)
    }
    why = await _explained(session, failed) if failed is not None else {}
    answers: dict[int, Answer] = {}
    for position, (write, fact_id) in enumerate(
        zip(writes, per_fact_results(outcome, len(writes)), strict=True)
    ):
        if fact_id:
            answers[write.place] = _stored(session, write, fact_id)
        elif position in maybe:
            answers[write.place] = _maybe_stored(
                session, write, maybe[position], UserOpAmbiguousError("not confirmed")
            )
        elif position in unsent and why.get("error") == FAILED:
            answers[write.place] = {"stored": False, "error": NOT_SENT}
        else:
            answers[write.place] = {
                "stored": False,
                **(why or {"already_stored": True, "message": "This is already stored."}),
            }
    return answers
