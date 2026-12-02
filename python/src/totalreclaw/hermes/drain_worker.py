"""Background worker that drains the pending-extract queue (internal #835).

One-shot sessions (``hermes chat -q``, gateway sessions that end fast) defer
their extraction to the pending queue because a finalize has about 8 s. The
inline drain at the next session start could only spend the same 8 s, so the
queue grew faster than it shrank and batches were extracted hours late.

This worker moves the drain off the session-start path:

* One daemon thread per process, started idempotently by ``on_session_start``
  and after a finalize journals a batch (modelled on ``_MirrorWorker``).
* One batch at a time (``drain_pending(limit=1)``), on a DEDICATED copy of the
  live state, so the live session's message buffer is never touched.
* Honours the relay read pause and the read-failure backoff: it waits and
  drains nothing while reads are blocked.
* A minimum gap between batches (``TOTALRECLAW_PENDING_DRAIN_GAP_SECONDS``,
  default 5 s); it exits when the queue is empty.
* Extraction itself is serialised with live auto-extraction by the lock in
  ``agent.lifecycle.auto_extract``.
* At-least-once: ``_drain_batches`` journals the batch back under a token
  before any LLM work, so a kill mid-batch leaves it queued.

``TOTALRECLAW_PENDING_DRAIN_WORKER=off`` disables the worker; the session-start
drain then runs inline as before.
"""
from __future__ import annotations

import copy
import logging
import os
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Optional

from totalreclaw import read_backoff
from totalreclaw.agent.pending_drain import drain_pending, has_pending, pending_summary

logger = logging.getLogger(__name__)

GAP_ENV = "TOTALRECLAW_PENDING_DRAIN_GAP_SECONDS"
DISABLE_ENV = "TOTALRECLAW_PENDING_DRAIN_WORKER"
DEFAULT_GAP_S = 5.0
#: Poll interval while reads are blocked (the wait ends early at the resume time).
DEFAULT_PAUSE_POLL_S = 30.0


def _env_gap() -> float:
    raw = os.environ.get(GAP_ENV, "").strip()
    if raw:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return DEFAULT_GAP_S


def worker_enabled() -> bool:
    return os.environ.get(DISABLE_ENV, "").strip().lower() not in ("off", "0", "false", "no")


def make_worker_state(live):
    """A dedicated state for one drained batch: same client and settings as
    ``live``, but its own message buffer, slots and session (never the live
    session's)."""
    st = copy.copy(live)
    st._messages = []
    st._last_processed_idx = 0
    st._session_slots = {}
    st._active_conversation_key = None
    st._pending_extract_buffer = []
    st._session_id = None
    st._turn_count = 0
    st._quota_warning = None
    st._extraction_deferred = False
    st._extraction_outage_streak = 0
    st._extraction_requeued = False
    st._extraction_llm_outage = False
    return st


def _blocked_for(client) -> Optional[float]:
    """Seconds until relay reads may be tried again, ``None`` when they may."""
    from totalreclaw.agent.lifecycle import _real_read_block

    outage = read_backoff.current()
    if outage is not None:
        return max(1.0, outage.remaining_s)
    blk = _real_read_block(client)
    if blk is not None:
        try:
            return max(1.0, (blk.paused_until_utc - datetime.now(timezone.utc)).total_seconds())
        except Exception:
            return 60.0
    return None


def _oldest_minutes(oldest_iso: Optional[str]) -> int:
    if not oldest_iso:
        return 0
    try:
        from totalreclaw.subgraph_time import parse_subgraph_timestamp

        ts = parse_subgraph_timestamp(oldest_iso)
        return max(0, int((time.time() - ts) // 60)) if ts else 0
    except Exception:
        return 0


class DrainWorker:
    """See the module docstring."""

    def __init__(
        self,
        gap_s: Optional[float] = None,
        pause_poll_s: float = DEFAULT_PAUSE_POLL_S,
    ) -> None:
        self._gap_s = gap_s
        self._pause_poll_s = pause_poll_s
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._wake = False
        self._stop = threading.Event()

    # ---- control ----------------------------------------------------

    def start(self, live_state) -> bool:
        """Start the worker thread if none runs (idempotent). ``False`` when it
        cannot start (disabled, or the interpreter is shutting down)."""
        if not worker_enabled():
            return False
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                self._wake = True  # it re-checks the queue before it exits
                return True
            self._stop.clear()
            self._wake = False
            try:
                t = threading.Thread(
                    target=self._thread_main, args=(live_state,),
                    name="totalreclaw-pending-drain", daemon=True,
                )
                t.start()
            except RuntimeError as exc:  # "can't create new thread at interpreter shutdown"
                logger.debug("pending-extract: worker not started: %s", exc)
                return False
            self._thread = t
            return True

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        t = self._thread
        if t is not None and t is not threading.current_thread():
            t.join(timeout)

    def join(self, timeout: float = 10.0) -> bool:
        """Wait until the worker thread has exited. True when it did."""
        t = self._thread
        if t is None:
            return True
        t.join(timeout)
        return not t.is_alive()

    def is_running(self) -> bool:
        t = self._thread
        return t is not None and t.is_alive()

    # ---- loop -------------------------------------------------------

    def _thread_main(self, live_state) -> None:
        try:
            while True:
                self.run_until_idle(live_state)
                with self._lock:
                    if self._wake and not self._stop.is_set():
                        self._wake = False
                        continue
                    self._thread = None
                    return
        except BaseException:
            with self._lock:
                self._thread = None
            raise

    def run_until_idle(self, live_state) -> int:
        """Drain batches one at a time until the queue is empty, a batch did
        not land (outage / reads paused again) or :meth:`stop` was called.
        Returns the number of messages that landed."""
        from totalreclaw.agent.lifecycle import _owner_addresses

        gap = _env_gap() if self._gap_s is None else self._gap_s
        landed = 0
        first = True
        try:
            while not self._stop.is_set():
                client = live_state.get_client()
                owners = _owner_addresses(live_state) if client is not None else []
                if not owners or not has_pending(owners):
                    break
                wait = _blocked_for(client)
                if wait is not None:
                    if self._stop.wait(min(wait, self._pause_poll_s)):
                        break
                    continue
                if not first and self._stop.wait(gap):
                    break
                first = False
                outcome = self._drain_one(live_state, owners)
                if outcome is None:
                    break
                n, ok = outcome
                landed += n
                if not ok:
                    break
        except Exception as exc:  # noqa: BLE001 - best effort, the journal keeps the batch
            logger.warning("TotalReclaw: pending-drain worker stopped: %s", exc)
        finally:
            if landed:
                self._notify(live_state, landed)
        return landed

    def _drain_one(self, live_state, owners) -> Optional[tuple[int, bool]]:
        """Take the oldest batch and extract it on a dedicated state.
        ``None`` when the queue was empty; else ``(landed, ok)`` where ``ok``
        is False when the batch was queued again (reads paused, LLM outage)."""
        from totalreclaw.hermes import hooks

        batches = drain_pending(owners, with_meta=True, limit=1)
        if not batches:
            return None
        wstate = make_worker_state(live_state)
        try:
            landed = hooks._drain_batches(wstate, batches)
        finally:
            try:
                wstate.clear_messages()
            except Exception:
                pass
        ok = not (
            getattr(wstate, "_extraction_requeued", False) is True
            or getattr(wstate, "_extraction_llm_outage", False) is True
        )
        left, oldest = pending_summary(owners)
        logger.info(
            "pending-extract: drained 1, %d left, oldest %dm", left, _oldest_minutes(oldest),
        )
        return landed, ok

    @staticmethod
    def _notify(live_state, landed: int) -> None:
        """The same user-visible note the inline drain showed, now on the live
        state so the next live turn carries it."""
        logger.info(
            "TotalReclaw: drained %d message(s) from prior interpreter-shutdown race.", landed,
        )
        text = (
            f"TotalReclaw: caught up on auto-extraction for {landed} "
            f"message(s) deferred from a prior CLI session."
        )
        try:
            push = getattr(live_state, "push_quota_notice", None)
            if callable(push):
                push(text)
            else:
                live_state.set_quota_warning(text)
        except Exception:
            pass


_WORKER = DrainWorker()


def get_worker() -> DrainWorker:
    return _WORKER


def ensure_started(live_state) -> bool:
    """Start the process-wide drain worker (idempotent). ``False`` when it
    could not start; the caller then drains inline."""
    return _WORKER.start(live_state)
