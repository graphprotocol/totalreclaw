"""Complete forget: would this write bring a forgotten fact back? (#934, section 5).

Core decides (``check_forgotten_write``, ``clean_summary``, ``row_hits``).
A core without them fails at import: an older core must not silently store what
the user forgot. When core raises on one input, a fact is checked with the
older rules and a summary is not stored. Nothing here logs or returns memory
text.
"""
from __future__ import annotations

import json
import logging
import time
from typing import Optional, Sequence

from totalreclaw_core import check_forgotten_write, clean_summary, row_hits

from totalreclaw.forget_guard import ForgetLedger, is_forget_request, match_forgotten_units

logger = logging.getLogger(__name__)

_CRYSTAL_SUBTYPE = "session_crystal"


def ledger_entries(client) -> list[dict]:
    """The client's forget-ledger entries, or ``[]`` (unconfigured, mocks, errors)."""
    try:
        ledger = getattr(client, "forget_ledger", None)
        return ledger.entries() if isinstance(ledger, ForgetLedger) else []
    except Exception as e:
        logger.debug("forget ledger read failed: %s", type(e).__name__)
        return []


def _embed(text: str) -> Optional[list]:
    try:
        from totalreclaw.embedding import get_embedding

        return get_embedding(text)
    except Exception as e:
        logger.debug("forget check: embed failed: %s", type(e).__name__)
        return None


def core_check(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict],
    listed: Optional[str] = None,
) -> Optional[dict]:
    """Core ``check_forgotten_write``: ``{"decision": "request" | "note" |
    "restates", "id"?}`` or ``None``."""
    try:
        return json.loads(check_forgotten_write(
            text or "",
            json.dumps(list(embedding)) if embedding else "null",
            # *listed*: *entries* as JSON, by a caller that checks many texts.
            listed if listed is not None else json.dumps(list(entries)),
        ))
    except Exception as e:
        logger.warning("forget check: core failed (%s); using the older rules", type(e).__name__)
        return {"decision": "request"} if is_forget_request(text) else None


def write_hit(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> Optional[dict]:
    """:func:`core_check`, then the per-unit embedding rules (internal#833)."""
    found = core_check(text, embedding, entries)
    if not entries or (found and found["decision"] != "restates"):
        return found
    # The local rules also give the reason for the log, and add the per-unit
    # embedding checks core does not run.
    try:
        match = match_forgotten_units(text, embedding, entries, _embed)
    except Exception as e:
        logger.debug("forget ledger match failed: %s", type(e).__name__)
        return found
    if not match:
        return found
    reason = match.get("reason", "?")
    if match.get("unit"):
        reason = f"{reason}, unit"
    return {"decision": "restates", "id": match.get("id", "?"), "reason": reason}


def describe(hit: dict) -> str:
    """Why a write was refused, for logs: ids and categories only."""
    if hit["decision"] == "request":
        return "forget-request note"
    if hit["decision"] == "note":
        return f"note about forgotten fact {hit.get('id', '?')}"
    reason = f" ({hit['reason']})" if hit.get("reason") else ""
    return f"restates forgotten fact {hit.get('id', '?')}{reason}"


def clean_summary_parts(
    text: str, metadata: dict, entries: Sequence[dict]
) -> Optional[tuple[str, dict]]:
    """A new session Crystal without its forgotten parts: ``(text, metadata)``,
    or ``None`` when nothing is left."""
    if not entries:
        return text, metadata
    try:
        out = json.loads(clean_summary(
            json.dumps({"text": text, "metadata": metadata}), json.dumps(list(entries))
        ))
        if out is None:
            return None
        if not out.get("dropped"):
            return text, metadata
        blob = json.loads(out["blob"])
        return blob["text"], blob.get("metadata") or {}
    except Exception as e:  # not stored
        logger.warning("forget check: summary cleaning failed (%s)", type(e).__name__)
        return None


#: How long before the last message a forget still belongs to the conversation:
#: after a restart, or in an idle summary, only its last part is read.
CONVERSATION_SLACK_S = 24 * 3600


def conversation_since(messages: Sequence[dict], said_at: Optional[float] = None) -> float:
    """From when on a forget belongs to this conversation (epoch seconds): its
    first message, or the day before its last one (*said_at*, now when not
    known). The messages carry their time, also in the queue."""
    times = [m.get("at") for m in messages if isinstance(m, dict)]
    times = [t for t in times if isinstance(t, (int, float)) and not isinstance(t, bool)]
    return min([*times, (said_at or time.time()) - CONVERSATION_SLACK_S])


def strict_since(entries: Sequence[dict], since: Optional[float]) -> list[dict]:
    """*entries*, with those forgotten or asked about again since *since* marked
    ``strict``: for core every mention of them counts, not only a restatement.
    For session summaries only: an extracted fact that shares words with a
    forgotten one can be a new value or about somebody else."""
    if since is None:
        return list(entries)
    return [{**e, "strict": True} if (e.get("at") or 0) >= since else e for e in entries]


def drop_forgotten_reason(fact: dict, entries: Sequence[dict]) -> dict:
    """*fact* without a ``reasoning`` that brings a forgotten fact back; the
    reason is stored with the fact, so it is checked like the text."""
    reason = fact.get("reasoning")
    if not reason or not entries or not write_hit(reason, _embed(reason), entries):
        return fact
    logger.info("forget check: not storing the reason of a fact")
    return {**fact, "reasoning": None}


def _screen(fact: dict, entries: Sequence[dict], clean: bool) -> tuple[Optional[dict], Optional[dict]]:
    """``(fact to submit, None)``, or ``(None, why)``; *why* is the core
    decision and ledger id."""
    text = fact.get("text") or ""
    meta = fact.get("extra_metadata")
    crystal = isinstance(meta, dict) and meta.get("subtype") == _CRYSTAL_SUBTYPE
    if crystal and clean:
        cleaned = clean_summary_parts(text, meta, entries)
        if cleaned is None:
            return None, {"decision": "nothing_left"}
        new_text, new_meta = cleaned
        if new_text != text:
            fact = {**fact, "text": new_text, "embedding": _embed(new_text)}
            text = new_text
        if new_meta != meta:
            fact = {**fact, "extra_metadata": new_meta}
            meta = new_meta
    if crystal and _summary_still_hits(text, meta, entries):
        return None, {"decision": "summary_hit"}
    embedding = fact.get("embedding")
    if embedding is None and entries:
        embedding = _embed(text)
    hit = write_hit(text, embedding, entries)
    if hit:
        return None, hit
    return drop_forgotten_entities(drop_forgotten_reason(fact, entries), entries), None


def _entity_dict(entity: Any) -> dict:
    """The free text of an entity (an ``ExtractedEntity`` or a dict)."""
    if isinstance(entity, dict):
        return {k: entity[k] for k in ("name", "type", "role", "n", "tp", "r") if entity.get(k)}
    return {k: v for k in ("name", "type", "role") if (v := getattr(entity, k, None))}


def drop_forgotten_entities(fact: dict, entries: Sequence[dict]) -> dict:
    """*fact* without the entities whose name or role holds forgotten text: they
    are stored with the fact, and keyed for search (core ``clean_summary``
    decides what holds it)."""
    entities = fact.get("entities")
    if not entities or not entries:
        return fact
    needles = json.dumps(list(entries))

    def _holds(entity: Any) -> bool:
        try:
            out = json.loads(clean_summary(
                json.dumps({"text": "-", "entities": [_entity_dict(entity)]}), needles
            ))
            return out is None or bool(out.get("dropped"))
        except Exception as e:  # not stored
            logger.warning("forget check: entity check failed (%s)", type(e).__name__)
            return True

    kept = [e for e in entities if not _holds(e)]
    if len(kept) == len(entities):
        return fact
    logger.info("forget check: not storing %d entities of a fact", len(entities) - len(kept))
    return {**fact, "entities": kept or None}


def _summary_still_hits(text: str, metadata: dict, entries: Sequence[dict]) -> bool:
    """Core ``row_hits``: a session summary states the content as a whole or in
    one of its parts (a summary is more than one statement, so the write check
    alone is not enough)."""
    if not entries:
        return False
    try:
        return bool(row_hits(
            json.dumps({"text": text, "metadata": metadata}), json.dumps(list(entries))
        ))
    except Exception as e:  # not stored
        logger.warning("forget check: summary check failed (%s)", type(e).__name__)
        return True


def screen_writes(
    facts: Sequence[dict], entries: Sequence[dict], *, clean: bool = True
) -> tuple[list[tuple[int, dict]], list[dict]]:
    """The one check every automatic write path runs directly before it submits.

    Returns ``(kept, dropped)``: *kept* is ``(index, fact to submit)``;
    *dropped* is ``{"index", "decision", "id"?}``, with no text. A session
    Crystal is cleaned first, unless the caller already did (``clean=False``).
    """
    kept: list[tuple[int, dict]] = []
    dropped: list[dict] = []
    for index, fact in enumerate(facts):
        out, why = _screen(fact, entries, clean)
        if out is not None:
            kept.append((index, out))
            continue
        dropped.append({"index": index, "decision": why["decision"], "id": why.get("id")})
        logger.info(
            "forget check: not storing fact %d (%s, ledger id %s)",
            index, why["decision"], why.get("id") or "-",
        )
    return kept, dropped
