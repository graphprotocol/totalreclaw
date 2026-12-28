"""A memory service that does not answer: bounded tool calls, one clear sentence.

A relay request waits up to 30 s. A tool call makes several, one after another,
so with a silent relay a call could take two minutes while hosts give up at
about 60 s. Inside :func:`one_call` a read, and each request before a send,
waits :data:`REQUEST_TIMEOUT_S`. After one that got no answer the call reads
nothing more. It sends nothing more if a request other than a search was the
silent one, so a memory is still saved when only search is down. The send
itself and the wait for its receipt are not changed, and neither is work
outside a tool call (drain, queue, background import).
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Awaitable, Callable, Iterator, Optional

import httpx

#: The same words as the MCP server and the OpenClaw plugin.
SENTENCE = (
    "TotalReclaw cannot reach the memory service now; "
    "do not say that there are no memories."
)
#: How long one read may take inside a tool call. A normal slow relay answers
#: in a few seconds; two silent requests still end before a host gives up.
REQUEST_TIMEOUT_S = 20.0

# The kinds ("search", "relay") that gave no answer; ``None`` outside a call.
_CALL: ContextVar[Optional[set]] = ContextVar("totalreclaw_tool_call", default=None)


# Filled when a search lost a part of what it asked for.
_LOST: ContextVar[Optional[list]] = ContextVar("totalreclaw_search_lost", default=None)


class MemoryServiceSilent(httpx.ReadTimeout):
    """Not asked or not sent: the service gave no answer earlier in this call."""


@contextmanager
def one_call() -> Iterator[None]:
    token = _CALL.set(set())
    try:
        yield
    finally:
        _CALL.reset(token)


def in_tool_call() -> bool:
    return _CALL.get() is not None


def leave_call() -> None:
    """For work that goes on after the tool call that started it."""
    _CALL.set(None)


@contextmanager
def follow_up() -> Iterator[None]:
    """For a read that completes an answer the call already has: it is asked
    once, with the same time limit, also after a silent request."""
    silent = _CALL.get()
    if silent is None:
        yield
        return
    own: set = set()
    token = _CALL.set(own)
    try:
        yield
    finally:
        _CALL.reset(token)
        silent |= own


@contextmanager
def watch_search() -> Iterator[list]:
    """The list is not empty afterwards when a search could not read everything."""
    lost: list = []
    token = _LOST.set(lost)
    try:
        yield lost
    finally:
        _LOST.reset(token)


def note_lost() -> None:
    lost = _LOST.get()
    if lost is not None:
        lost.append(True)


def stop_if_silent(sending: bool = False) -> None:
    silent = _CALL.get()
    if silent and (not sending or "relay" in silent):
        exc = MemoryServiceSilent("no answer from the memory service")
        if sending:
            exc.nothing_sent = True  # forget and the batch path need not ask
        raise exc


async def ask(
    request: Callable[..., Awaitable[Any]], kind: str = "relay", sending: bool = False,
) -> Any:
    """Send one request under the rule of the running call. *request* takes the
    keyword arguments for the HTTP method."""
    stop_if_silent(sending)
    silent = _CALL.get()
    if silent is None:
        return await request()
    try:
        return await request(timeout=REQUEST_TIMEOUT_S)
    except httpx.TimeoutException:
        silent.add(kind)
        raise


class UnusableAnswer(RuntimeError):
    """The service answered with something that is not an answer."""


def is_unreachable(exc: BaseException) -> bool:
    """No connection, no answer in time, a server error, an unusable answer or a
    sign-in the service refused (never to be read as an empty vault)."""
    from totalreclaw.relay import SubgraphQueryError
    from totalreclaw.relay_login import SignInFailed

    if isinstance(exc, (httpx.TransportError, SubgraphQueryError, UnusableAnswer, SignInFailed)):
        return True
    return isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code >= 500


def failure(exc: BaseException) -> dict:
    """The error fields of a tool reply. ``error`` is never empty."""
    detail = str(exc) or type(exc).__name__
    if is_unreachable(exc):
        return {"error": SENTENCE, "cause": detail}
    return {"error": detail}
