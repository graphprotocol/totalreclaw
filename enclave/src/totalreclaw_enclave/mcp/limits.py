"""Limits around ``/mcp`` that belong to one caller and to the process.

``CallLimit`` (after the token check) bounds the requests that are open at the
same time: a few per connection, some more per vault, so that one user cannot take
every place, and a number for the process. Above it the answer is ``503`` with ``Retry-After``.
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Final

from starlette.types import ASGIApp, Receive, Scope, Send

from totalreclaw_enclave.mcp.auth import GRANT_SCOPE_KEY, send_unavailable

logger = logging.getLogger(__name__)

MAX_OPEN_PER_GRANT: Final = 8
MAX_OPEN_PER_VAULT: Final = 16
MAX_OPEN: Final = 128


class CallLimit:
    def __init__(
        self,
        app: ASGIApp,
        *,
        per_grant: int = MAX_OPEN_PER_GRANT,
        per_vault: int = MAX_OPEN_PER_VAULT,
        total: int = MAX_OPEN,
    ) -> None:
        self.app = app
        self._per_grant = per_grant
        self._per_vault = per_vault
        self._total = total
        self._grants: Counter[str] = Counter()
        self._vaults: Counter[str] = Counter()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        grant = scope[GRANT_SCOPE_KEY]
        full = (
            "grant"
            if self._grants[grant.grant_id] >= self._per_grant
            else "vault"
            if self._vaults[grant.vault_id] >= self._per_vault
            else "process"
            if self._grants.total() >= self._total
            else None
        )
        if full is not None:
            logger.warning("mcp.calls.limit", extra={"reason": full})
            await send_unavailable(send)
            return
        places = ((self._grants, grant.grant_id), (self._vaults, grant.vault_id))
        for counter, key in places:
            counter[key] += 1
        try:
            await self.app(scope, receive, send)
        finally:
            for counter, key in places:
                counter[key] -= 1
                if not counter[key]:
                    del counter[key]
