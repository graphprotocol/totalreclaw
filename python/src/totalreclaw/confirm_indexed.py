"""Read-after-write primitive for Hermes — confirm a fact id has been indexed
by the subgraph after an on-chain mutation.

Wraps the pure-compute halves exported by ``totalreclaw_core``
(``confirm_lookup_query``, ``confirm_lookup_parse``: they find a fact on
DataEdge V1 and V2) in an async polling loop. The subgraph indexer typically lags 5-30s behind L1 inclusion on
Gnosis production; without this wait, mutation helpers (``pin_fact``,
``unpin_fact``, ``forget_fact``) can return before a follow-up
``client.export()`` / ``client.recall()`` sees the new state.

Mnemonic isolation: this helper never touches the mnemonic, encryption
key, or any decrypted blob. It only reads the public ``{id, owner, isActive,
blockNumber}`` of a fact.
"""

from __future__ import annotations

import asyncio
import logging
from typing import Optional, Literal

import totalreclaw_core as _core

from . import fact_ids
from .relay import RelayClient, RelayReadBlocked

logger = logging.getLogger(__name__)

ExpectDirection = Literal["active", "inactive"]


def _default_poll_ms() -> int:
    fn = getattr(_core, "confirm_indexed_default_poll_ms", None)
    return int(fn()) if callable(fn) else 1_000


def _default_timeout_ms() -> int:
    fn = getattr(_core, "confirm_indexed_default_timeout_ms", None)
    return int(fn()) if callable(fn) else 30_000


async def confirm_indexed(
    fact_id: str,
    relay: RelayClient,
    *,
    owner: str,
    expect: ExpectDirection = "active",
    poll_interval_ms: Optional[int] = None,
    timeout_ms: Optional[int] = None,
) -> bool:
    """Poll the subgraph until the fact id reaches the expected state.

    Parameters
    ----------
    fact_id
        The UUID of the fact to confirm. After ``pin_fact`` / retype / etc.
        this is the **new** fact id (the supersession target). For
        ``forget_fact`` this is the **original** fact id whose ``isActive``
        bit is being flipped.
    relay
        Configured RelayClient — already knows the subgraph endpoint via
        ``relay.query_subgraph``.
    owner
        The Smart Account that sent the write (the UserOp sender), never the
        EOA. Raises ``ValueError`` when ``fact_id`` belongs to another account.
    expect
        ``"active"`` (default) — resolve when the fact's row is active.
        ``"inactive"`` — resolve when the fact's row is inactive. Use it for
        forget. A missing row resolves neither: it can mean "not indexed yet"
        or "not on the deployment that answered".
    poll_interval_ms / timeout_ms
        Override the defaults from the Rust core (1s / 30s).

    Returns
    -------
    bool
        ``True`` when the resolution condition was met inside the timeout
        budget, ``False`` on timeout. The on-chain write is **already
        acknowledged** before this function is called — a ``False`` return
        only means the subgraph is still propagating, not that the chain
        write failed. Callers should surface this to users as ``partial=
        True`` rather than as an error.
    """
    poll_ms = poll_interval_ms if poll_interval_ms is not None else _default_poll_ms()
    total_ms = timeout_ms if timeout_ms is not None else _default_timeout_ms()
    query = fact_ids.confirm_lookup_query()
    # ``fact_id`` in either form; errors surface here, not inside the poll.
    ids = fact_ids.lookup_ids(owner, fact_id)
    fact_id = fact_ids.to_payload_id(owner, fact_id)
    variables = {"ids": ids, "owner": owner.lower()}

    start = asyncio.get_event_loop().time()
    deadline = start + (total_ms / 1000.0)

    attempts = 0
    while asyncio.get_event_loop().time() < deadline:
        attempts += 1
        try:
            data = await relay.query_subgraph(query, variables)
            if fact_ids.confirm_lookup_parse(owner, fact_id, data) == expect:
                logger.debug(
                    "confirm_indexed: fact_id=%s expect=%s resolved after %d attempts",
                    fact_id,
                    expect,
                    attempts,
                )
                return True
        except RelayReadBlocked as exc:
            # Reads are paused (quota / rate limit) — degrade FAST rather
            # than polling to the timeout. The on-chain write this is
            # confirming is already acknowledged; callers already treat a
            # ``False`` return as ``partial=True``, not an error. #662.
            logger.info(
                "confirm_indexed: fact_id=%s expect=%s — reads paused (%s); "
                "not polling further",
                fact_id,
                expect,
                exc,
            )
            return False
        except Exception as exc:  # pragma: no cover — best-effort polling
            logger.debug("confirm_indexed: poll attempt failed: %s", exc)

        # Sleep before the next attempt — but only if there's still budget.
        remaining = deadline - asyncio.get_event_loop().time()
        if remaining <= 0:
            break
        await asyncio.sleep(min(poll_ms / 1000.0, remaining))

    logger.info(
        "confirm_indexed: fact_id=%s expect=%s NOT resolved within %dms (%d attempts)",
        fact_id,
        expect,
        total_ms,
        attempts,
    )
    return False
