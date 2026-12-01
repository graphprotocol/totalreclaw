"""Process-level backoff for failing relay reads (5xx or network errors).

The relay's read pause (``RelayClient.read_block``) covers quota and rate
limits (HTTP 429 / read quota). It does not cover an outage: while reads fail
with HTTP 502 or a connection error, every background step that needs a vault
view (the session-start drain, the finalize extraction, auto-extraction and the
queued-store drain) used to spend its whole time budget on failing reads before
it took its deferral path. Hermes 2.7.0rc1 QA, finding #3.

This module keeps one small piece of state for the process:

* a read that fails with a 5xx or a network error calls :func:`record_failure`;
  the first failure sets a backoff of :data:`BASE_S` seconds, and every failure
  that happens after a backoff has expired (a probe) doubles it, up to
  :data:`MAX_S`;
* the first successful read calls :func:`reset`;
* read-dependent background steps ask :func:`current` and, while it returns a
  :class:`Backoff`, take their deferral path at once without trying a read.

A failure while a backoff is active (a user-initiated recall, which keeps one
attempt) does not extend or double it. 429 and quota errors never come here.
Logs carry the HTTP status or error class, never fact text.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Callable, Optional

BASE_S = 60.0
MAX_S = 900.0  # 15 minutes

#: Monotonic clock; tests replace it.
_clock: Callable[[], float] = time.monotonic


@dataclass(frozen=True)
class Backoff:
    """An active backoff."""

    label: str  # "HTTP 502" or the network error class name
    delay_s: float  # length of the current backoff window
    remaining_s: float


_lock = threading.Lock()
_failures = 0
_until = 0.0
_delay = 0.0
_label = ""


def record_failure(label: str) -> Optional[float]:
    """Note a failed read (5xx / network error). Returns the new backoff in
    seconds, or ``None`` when a backoff is already active (unchanged)."""
    global _failures, _until, _delay, _label
    with _lock:
        now = _clock()
        if _failures and now < _until:
            return None
        _failures += 1
        _delay = min(MAX_S, BASE_S * (2 ** min(_failures - 1, 30)))
        _until = now + _delay
        _label = label
        return _delay


def reset() -> None:
    """A read succeeded: the next failure starts again at :data:`BASE_S`."""
    global _failures, _until, _delay, _label
    with _lock:
        if not _failures:
            return
        _failures = 0
        _until = 0.0
        _delay = 0.0
        _label = ""


def current() -> Optional[Backoff]:
    """The active backoff, or ``None`` (none set, or its window has passed:
    the next read is the probe)."""
    with _lock:
        if not _failures:
            return None
        remaining = _until - _clock()
        if remaining <= 0:
            return None
        return Backoff(label=_label, delay_s=_delay, remaining_s=remaining)


def describe(
    backoff: Backoff, what: str, queued: int, unit: str = "batch(es)", *, queued_word: bool = True,
) -> str:
    """The one log line a step writes when it defers because of *backoff*.
    ``queued_word=False`` is for messages that stay in the session buffer."""
    return (
        f"relay reads failing ({backoff.label}); deferring {what}, "
        f"backoff {backoff.delay_s:.0f}s, {queued} {unit}{' queued' if queued_word else ''}"
    )
