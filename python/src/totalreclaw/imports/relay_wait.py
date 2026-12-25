"""An import and a relay that answers 429 on ``/v1/bundler``.

The background import waits and sends the same write again. An import that
runs inside a tool call does not: it stops and says when to go on.
"""
from __future__ import annotations

import asyncio
import random
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Awaitable, Callable, Optional

import httpx

from totalreclaw.relay import _retry_after_seconds
from totalreclaw.userop import NothingSentError

#: The most one write waits before the import stops.
WAIT_CAP_S = 65 * 60
FIRST_WAIT_S = 15.0
STEP_CAP_S = 600.0


def refused_wait(exc: BaseException) -> tuple[bool, Optional[float]]:
    """``(True, seconds or None)`` when *exc* is a 429 and nothing was sent.

    A write whose outcome is unknown is never sent again from here.
    """
    if not (getattr(exc, "nothing_sent", False) or isinstance(exc, NothingSentError)):
        return False, None
    seen: set[int] = set()
    cause: Optional[BaseException] = exc
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        if isinstance(cause, httpx.HTTPStatusError) and cause.response.status_code == 429:
            try:
                body: Any = cause.response.json()
            except Exception:
                body = None
            return True, _retry_after_seconds(cause.response, body)
        cause = cause.__cause__ or cause.__context__
    return False, None


def clock_in(seconds: float) -> str:
    """The time of day *seconds* from now, as ``HH:MM UTC``."""
    at = datetime.now(timezone.utc) + timedelta(seconds=seconds + 59)
    return at.strftime("%H:%M UTC")


async def send_when_free(
    send: Callable[[], Awaitable[Any]],
    *,
    wait: bool,
    stopped: Callable[[], bool],
    on_pause: Callable[[Optional[float]], None],
    on_busy: Callable[[float], None],
) -> Any:
    """``send()`` again after each 429 while *wait* is set.

    ``on_pause(seconds)`` before a pause and ``on_pause(None)`` after it.
    ``on_busy(seconds)`` when no pause is taken: the 429 is then raised.
    """
    waited = 0.0
    attempt = 0
    while True:
        try:
            return await send()
        except Exception as exc:
            refused, named = refused_wait(exc)
            if not refused:
                raise
            base = named if named is not None else min(FIRST_WAIT_S * 2 ** attempt, STEP_CAP_S)
            # A little later than named, and not all clients at the same moment.
            pause = max(base, 1.0) + random.uniform(0, 2)
            if not wait or waited + pause > WAIT_CAP_S:
                on_busy(pause)
                raise
            on_pause(pause)
            end = time.monotonic() + pause
            while time.monotonic() < end:
                if stopped():
                    raise
                await asyncio.sleep(min(1.0, max(end - time.monotonic(), 0.01)))
            on_pause(None)
            waited += pause
            attempt += 1
