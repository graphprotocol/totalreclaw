"""Does the chain still take a connection's key? A key that the owner turned off,
or whose end date is over, ends its connection like Disconnect does."""

from __future__ import annotations

import asyncio
import enum
import logging
from typing import TYPE_CHECKING, Final

import httpx
from totalreclaw.userop import session_key_active, session_key_gone

from totalreclaw_enclave.oauth.grants import end_connection
from totalreclaw_enclave.rows import Row, SignedRows

if TYPE_CHECKING:
    from totalreclaw_enclave.deps import Deps
    from totalreclaw_enclave.settings import Settings

logger = logging.getLogger(__name__)

RECHECK_S: Final = 300
# Without a usable answer of the chain a connection goes on this long after the last good one.
GRACE_S: Final = 3600
RETRY_S: Final = 60
# A node can be a block behind: a "no" is asked again after this.
AGAIN_S: float = 2.0
CHAIN_TIMEOUT_S: Final = 10.0
# Apart from the reads for sign-ins, so that strangers cannot use up these places.
MAX_AT_ONCE: Final = 4


class Verdict(enum.Enum):
    GOOD = "good"
    ENDED = "ended"
    UNKNOWN = "unknown"  # no usable answer for too long


class KeyChecks:
    def __init__(self, settings: Settings, deps: Deps, rows: SignedRows) -> None:
        self._settings = settings
        self._deps = deps
        self._rows = rows
        self._at_once = asyncio.Semaphore(MAX_AT_ONCE)
        # connection -> (time of the last good answer, time of the last unusable one)
        self._seen: dict[str, tuple[int, int | None]] = {}
        self._asking: dict[str, asyncio.Lock] = {}

    async def ask(self, account: str, address: str) -> bool:
        """The chain's answer now. Raises without a usable one."""
        async with self._at_once, httpx.AsyncClient(timeout=CHAIN_TIMEOUT_S) as http:
            return await session_key_active(
                http, account, address, self._settings.chain_id, self._settings.data_edge
            )

    async def verdict(self, row: Row, *, fresh: bool = False) -> Verdict:
        """For the connection of this key row. ``fresh``: ask now, whatever was said before."""
        grant_id = row["grant_id"]
        async with self._asking.setdefault(grant_id, asyncio.Lock()):
            now = self._deps.clock.now()
            # The connect itself asked the chain when the row was made.
            good, failed = self._seen.get(grant_id, (row["created_at"], None))
            if not fresh:
                if now - good < RECHECK_S:
                    return Verdict.GOOD
                if failed is not None and now - failed < RETRY_S:
                    return Verdict.GOOD if now - good <= GRACE_S else Verdict.UNKNOWN
            try:
                active = await self.ask(row["vault_id"], row["key_address"])
                if not active:
                    await asyncio.sleep(AGAIN_S)
                    active = await self.ask(row["vault_id"], row["key_address"])
            except Exception as exc:
                logger.warning("memory.key.unchecked", extra={"error": type(exc).__name__})
                self._seen[grant_id] = (good, now)
                return Verdict.GOOD if now - good <= GRACE_S else Verdict.UNKNOWN
            if active:
                self._seen[grant_id] = (now, None)
                return Verdict.GOOD
            await self._end(row)
            return Verdict.ENDED

    async def _end(self, row: Row) -> None:
        vault_id, grant_id = row["vault_id"], row["grant_id"]
        now, max_age_s = self._deps.clock.now(), self._settings.grant_max_age_days * 86400
        left = await self._deps.db.run(
            lambda conn: end_connection(
                conn, self._rows, self._deps.audit, vault_id, grant_id, "key_ended", now, max_age_s
            )
        )
        session_key_gone(vault_id, row["key_address"])
        self._seen.pop(grant_id, None)
        if left == 0:
            self._deps.vault_removed(vault_id)
