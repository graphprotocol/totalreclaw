"""Read-after-write primitive for Hermes — confirm a fact id has been indexed
by the subgraph after an on-chain mutation.

Wraps ``totalreclaw_core.confirm_lookup_parse`` (it finds a fact on DataEdge
V1 and V2) in an async polling loop. The query is core's
``confirm_lookup_query`` widened to many facts, so a batch costs one query per
poll. The interval doubles after each poll, within the same total budget. The subgraph indexer typically lags 5-30s behind L1 inclusion on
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
from .unreachable import MemoryServiceSilent

logger = logging.getLogger(__name__)

ExpectDirection = Literal["active", "inactive"]


#: Facts per poll query (two lookup ids each).
BATCH_SIZE = 50

#: ``expect="inactive"``: polls before giving up on a fact that never had a row.
MISSING_GIVE_UP_POLLS = 3

FACT_STATES_QUERY = """
  query ConfirmLookupMany($ids: [ID!]!, $owner: Bytes!, $first: Int!) {
    facts(where: { id_in: $ids, owner: $owner }, first: $first) {
      id
      owner
      isActive
      blockNumber
    }
  }
"""


def _now() -> float:
    return asyncio.get_event_loop().time()


async def _sleep(seconds: float) -> None:
    await asyncio.sleep(seconds)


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
    unmined: bool = False,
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
        First interval and total budget; defaults from the Rust core (1s /
        30s). The interval doubles after each poll (1, 2, 4, 8 s ...).

    Returns
    -------
    bool
        ``True`` when the resolution condition was met inside the timeout
        budget, ``False`` otherwise. The on-chain write is **already
        acknowledged** before this function is called — a ``False`` return
        only means the subgraph does not show it (yet), not that the chain
        write failed. Callers should surface this to users as ``partial=
        True`` rather than as an error.
    """
    return await confirm_indexed_many(
        [fact_id], relay, owner=owner, expect=expect,
        poll_interval_ms=poll_interval_ms, timeout_ms=timeout_ms,
        unmined=unmined,
    )


async def confirm_indexed_many(
    fact_ids_: list[str],
    relay: RelayClient,
    *,
    owner: str,
    expect: ExpectDirection = "active",
    poll_interval_ms: Optional[int] = None,
    timeout_ms: Optional[int] = None,
    unmined: bool = False,
) -> bool:
    """:func:`confirm_indexed` for several facts of one owner: ``True`` only
    when every fact reaches ``expect``. One owner-scoped ``id_in`` query per
    poll and per :data:`BATCH_SIZE` facts.

    ``expect="inactive"`` gives up after :data:`MISSING_GIVE_UP_POLLS` polls
    when a fact has never had a row: a forget of a fact the answering
    deployment does not have would otherwise poll for the whole budget.

    ``unmined=True``: the write was only just accepted by the bundler, so the
    poll at time zero cannot succeed and is left out (#936). Later polls happen
    at the same times as without it.

    A poll that fails does not count towards the give-up: only an answer that
    has no row does.
    """
    poll_ms = poll_interval_ms if poll_interval_ms is not None else _default_poll_ms()
    total_ms = timeout_ms if timeout_ms is not None else _default_timeout_ms()
    # Either form; errors surface here, not inside the poll.
    lookups = {fact_ids.to_payload_id(owner, f): fact_ids.lookup_ids(owner, f) for f in fact_ids_}
    pending = list(lookups)
    seen: set[str] = set()
    label = pending[0] if len(pending) == 1 else f"{len(pending)} facts"

    deadline = _now() + total_ms / 1000.0
    attempts = 0
    interval = poll_ms / 1000.0
    missing_answers = 0
    if unmined:
        await _sleep(min(interval, total_ms / 1000.0))
        interval *= 2
    while pending:
        attempts += 1
        try:
            polled = list(pending)
            for start in range(0, len(polled), BATCH_SIZE):
                chunk = polled[start:start + BATCH_SIZE]
                ids = [i for f in chunk for i in lookups[f]]
                data = await relay.query_subgraph(
                    FACT_STATES_QUERY, {"ids": ids, "owner": owner.lower(), "first": len(ids)}
                )
                for f in chunk:
                    state = fact_ids.confirm_lookup_parse(owner, f, data)
                    if state != "missing":
                        seen.add(f)
                    if state == expect:
                        pending.remove(f)
            if any(f not in seen for f in pending):
                missing_answers += 1
            if not pending:
                logger.debug(
                    "confirm_indexed: %s expect=%s resolved after %d attempts",
                    label, expect, attempts,
                )
                return True
        except RelayReadBlocked as exc:
            # Reads are paused (quota / rate limit) — degrade FAST rather
            # than polling to the timeout. The on-chain write this is
            # confirming is already acknowledged; callers already treat a
            # ``False`` return as ``partial=True``, not an error. #662.
            logger.info(
                "confirm_indexed: %s expect=%s — reads paused (%s); not polling further",
                label, expect, exc,
            )
            return False
        except MemoryServiceSilent:
            return False
        except Exception as exc:  # pragma: no cover — best-effort polling
            logger.debug("confirm_indexed: poll attempt failed: %s", exc)

        if expect == "inactive" and missing_answers >= MISSING_GIVE_UP_POLLS and any(
            f not in seen for f in pending
        ):
            logger.info(
                "confirm_indexed: %s expect=inactive — no row in %d answers; giving up",
                label, missing_answers,
            )
            return False
        # Sleep before the next attempt — but only if there's still budget.
        remaining = deadline - _now()
        if remaining <= 0:
            break
        await _sleep(min(interval, remaining))
        interval *= 2

    logger.info(
        "confirm_indexed: %s expect=%s NOT resolved within %dms (%d attempts)",
        label, expect, total_ms, attempts,
    )
    return False
