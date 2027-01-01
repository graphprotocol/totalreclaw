"""Limits around ``/mcp`` that belong to one caller and to the process.

``CallLimit`` (after the token check) bounds the requests that are open at the
same time: a few per connection, so that one user cannot take every place, and a
number for the process. Above it the answer is ``503`` with ``Retry-After``.
"""

from __future__ import annotations

import logging
from collections import Counter
from typing import Final

from starlette.types import ASGIApp, Receive, Scope, Send

from totalreclaw_enclave.mcp.auth import GRANT_SCOPE_KEY, send_unavailable

logger = logging.getLogger(__name__)

MAX_OPEN_PER_GRANT: Final = 8
MAX_OPEN: Final = 128


class CallLimit:
    def __init__(self, app: ASGIApp, *, per_grant: int = MAX_OPEN_PER_GRANT, total: int = MAX_OPEN) -> None:
        self.app = app
        self._per_grant = per_grant
        self._total = total
        self._open: Counter[str] = Counter()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        grant_id = scope[GRANT_SCOPE_KEY].grant_id
        if self._open[grant_id] >= self._per_grant or self._open.total() >= self._total:
            own = self._open[grant_id] >= self._per_grant
            logger.warning("mcp.calls.limit", extra={"reason": "grant" if own else "process"})
            await send_unavailable(send)
            return
        self._open[grant_id] += 1
        try:
            await self.app(scope, receive, send)
        finally:
            self._open[grant_id] -= 1
            if not self._open[grant_id]:
                del self._open[grant_id]
