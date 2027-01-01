"""The answer for a call that failed. Never the text of the error: it can hold an address or a memory."""

from __future__ import annotations

import logging
from typing import Any, Final

from totalreclaw.client import BatchStoreError, BundleDataEdgeUnresolvedError, TotalReclaw
from totalreclaw.fact_ids import FactNotFoundError, FactUnreadableError
from totalreclaw.operations import IndexSchemeUnconfirmedError
from totalreclaw.relay import (
    RelayClientTooOld,
    RelayPayloadRefused,
    RelayReadBlocked,
    RelayWriteQuotaExceeded,
)
from totalreclaw.unreachable import is_unreachable
from totalreclaw.userop import NothingSentError, UserOpAmbiguousError, UserOpDroppedError, UserOpRevertedError

from totalreclaw_enclave.mcp.registry import ToolError

logger = logging.getLogger(__name__)

UNREACHABLE: Final = (
    "TotalReclaw cannot reach the memory service now. Do not say that there are no memories. "
    "Try again in a few minutes."
)
READS_PAUSED: Final = (
    "The memory service refuses reads for now. Do not say that there are no memories. Try again later."
)
NOT_FOUND: Final = (
    "Nothing was changed: no memory with this id was found. Look it up with totalreclaw_recall. "
    "A memory saved a moment ago can take a minute to appear."
)
NOT_CHANGEABLE: Final = "Nothing was changed: this memory cannot be changed from here."
OUT_OF_SERVICE: Final = (
    "Nothing was changed: this service cannot write to the memory vault now. It is not the user's fault; "
    "try again later."
)
NOT_SENT: Final = "Nothing was changed: an earlier change is not finished yet. Try again in a minute."
NOT_WRITTEN: Final = "Nothing was changed: the write did not go through. Try again."
UNCONFIRMED: Final = (
    "The change was sent, but it is not confirmed yet. It may already be done: do not repeat it. "
    "Look with totalreclaw_recall in a few minutes."
)
FAILED: Final = "This did not work, and it is not certain whether something was changed. Look with totalreclaw_recall before you try again."


async def own_id(client: TotalReclaw, memory_id: str) -> str:
    """The form of the id that is stored. Raises for an id of another account."""
    try:
        return await client.payload_fact_id(memory_id.strip())
    except ValueError:
        raise ToolError(NOT_FOUND) from None


def quota(exc: RelayWriteQuotaExceeded) -> dict[str, Any]:
    until = f" It resets on {exc.resets_at:%d %B %Y} (UTC)." if exc.resets_at is not None else ""
    usage = f" ({exc.used} of {exc.limit})" if exc.used is not None and exc.limit is not None else ""
    return {
        "error": f"Nothing was stored: the monthly memory allowance of this account is used up{usage}.{until}",
        "error_code": "quota_exceeded",
        "next_step": "Tell the user. On the free plan, offer totalreclaw_upgrade. Do not try again before the reset.",
    }


def failure(exc: Exception) -> dict[str, Any]:
    if isinstance(exc, BatchStoreError):
        refused = [error for _places, error in exc.payload_refused]
        exc = next((cause for cause in (exc.too_old, *refused, exc.sign_in) if cause is not None), exc)
    if isinstance(exc, RelayWriteQuotaExceeded):
        return quota(exc)
    if isinstance(exc, UserOpAmbiguousError):
        return {"unconfirmed": True, "message": UNCONFIRMED}
    logger.warning("memory.tool.failed", exc_info=exc)
    if isinstance(exc, (BundleDataEdgeUnresolvedError, RelayClientTooOld, RelayPayloadRefused)):
        return {"error": OUT_OF_SERVICE}
    if isinstance(exc, RelayReadBlocked):
        return {"error": READS_PAUSED}
    if is_unreachable(exc):
        return {"error": UNREACHABLE}
    if isinstance(exc, NothingSentError):
        return {"error": NOT_SENT}
    if isinstance(exc, (UserOpDroppedError, UserOpRevertedError)):
        return {"error": NOT_WRITTEN}
    if isinstance(exc, (FactUnreadableError, IndexSchemeUnconfirmedError)):
        return {"error": NOT_CHANGEABLE}
    if isinstance(exc, FactNotFoundError):
        return {"error": NOT_FOUND}
    return {"error": FAILED}


def without_stored_text(answer: Any) -> Any:
    """The answer for a connection that may change memories but not read them."""
    if isinstance(answer, list):
        return [without_stored_text(one) for one in answer]
    if not isinstance(answer, dict):
        return answer
    stored = answer.get("existing_text")
    kept = {name: without_stored_text(value) for name, value in answer.items()}
    for name in ("existing_text", "text"):
        kept.pop(name, None)
    if stored and isinstance(kept.get("reason"), str):
        kept["reason"] = kept["reason"].replace(f': "{stored}"', "")
    return kept
