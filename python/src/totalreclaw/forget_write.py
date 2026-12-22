"""Complete forget: would this write bring a forgotten fact back? (#934, section 5).

Core decides (``check_forgotten_write``, ``clean_summary``). A core without
these functions keeps the older rules, so a write is never guarded less than
before. Nothing here logs or returns memory text.
"""
from __future__ import annotations

import json
import logging
from typing import Optional, Sequence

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


def _core_fn(name: str):
    try:
        import totalreclaw_core
    except ImportError:  # pragma: no cover - core is a hard dependency
        return None
    return getattr(totalreclaw_core, name, None)


def _embed(text: str) -> Optional[list]:
    try:
        from totalreclaw.embedding import get_embedding

        return get_embedding(text)
    except Exception as e:
        logger.debug("forget check: embed failed: %s", type(e).__name__)
        return None


def core_check(
    text: str, embedding: Optional[Sequence[float]], entries: Sequence[dict]
) -> Optional[dict]:
    """Core ``check_forgotten_write``: ``{"decision": "request" | "note" |
    "restates", "id"?}`` or ``None``."""
    fn = _core_fn("check_forgotten_write")
    if fn is not None:
        try:
            return json.loads(fn(
                text or "",
                json.dumps(list(embedding)) if embedding else "null",
                json.dumps(list(entries)),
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
    fn = _core_fn("clean_summary")
    if fn is None or not entries:
        return text, metadata
    try:
        out = json.loads(fn(
            json.dumps({"text": text, "metadata": metadata}), json.dumps(list(entries))
        ))
        if out is None:
            return None
        if not out.get("dropped"):
            return text, metadata
        blob = json.loads(out["blob"])
        return blob["text"], blob.get("metadata") or {}
    except Exception as e:
        # Fail closed: an unreadable answer must not let the summary through.
        logger.warning("forget check: summary cleaning failed (%s)", type(e).__name__)
        return None


def screen_write(fact: dict, entries: Sequence[dict]) -> Optional[dict]:
    """The fact dict to submit, or ``None`` when it must not be stored.

    A session Crystal is cleaned first; a changed text loses its embedding.
    """
    text = fact.get("text") or ""
    meta = fact.get("extra_metadata")
    if isinstance(meta, dict) and meta.get("subtype") == _CRYSTAL_SUBTYPE:
        cleaned = clean_summary_parts(text, meta, entries)
        if cleaned is None:
            logger.info("forget check: dropping a session Crystal with nothing left")
            return None
        new_text, new_meta = cleaned
        if new_text != text:
            fact = {**fact, "text": new_text, "embedding": _embed(new_text)}
            text = new_text
        if new_meta != meta:
            fact = {**fact, "extra_metadata": new_meta}
    embedding = fact.get("embedding")
    if embedding is None and entries:
        embedding = _embed(text)
    hit = write_hit(text, embedding, entries)
    if hit:
        logger.info("forget check: not storing: %s", describe(hit))
        return None
    return fact
