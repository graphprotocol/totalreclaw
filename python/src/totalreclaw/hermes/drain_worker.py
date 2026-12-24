"""Background worker that drains the pending-extract queue (internal #835).

One-shot sessions (``hermes chat -q``, gateway sessions that end fast) defer
their extraction to the pending queue because a finalize has about 8 s. The
inline drain at the next session start could only spend the same 8 s, so the
queue grew faster than it shrank and batches were extracted hours late.

This worker moves the drain off the session-start path:

* One daemon thread per process, started idempotently by ``on_session_start``
  and after a finalize journals a batch (modelled on ``_MirrorWorker``).
* One batch at a time (``claim_pending(limit=1)``), on a DEDICATED copy of the
  live state, so the live session's message buffer is never touched.
* Honours the relay read pause and the read-failure backoff: it waits and
  drains nothing while reads are blocked.
* A minimum gap between batches (``TOTALRECLAW_PENDING_DRAIN_GAP_SECONDS``,
  default 5 s); it exits when the queue is empty.
* Extraction itself is serialised with live auto-extraction by the lock in
  ``agent.lifecycle.auto_extract``. A live extraction never waits long for it
  (it defers to its next cycle), and the worker starts no new batch while the
  user was active within the last 20 s, so it drains between turns.
* A batch that was queued again (reads paused again, LLM outage) is retried
  after a pause, a bounded number of times per run.
* At-least-once: the batch is claimed, not removed, until its work is done,
  so a kill mid-batch leaves it queued.

``TOTALRECLAW_PENDING_DRAIN_WORKER=off`` disables the worker; the session-start
drain then runs inline as before.
"""
from __future__ import annotations

import atexit
import copy
import logging
import os
import sys
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Optional

from totalreclaw import read_backoff
from totalreclaw.agent.pending_drain import (
    claim_pending,
    has_pending,
    pending_summary,
    release_record,
    take_dropped_notice,
    count_refusal,
    REFUSALS,
    REFUSED_IN_A_ROW,
)

logger = logging.getLogger(__name__)

GAP_ENV = "TOTALRECLAW_PENDING_DRAIN_GAP_SECONDS"
DISABLE_ENV = "TOTALRECLAW_PENDING_DRAIN_WORKER"
DEFAULT_GAP_S = 5.0
#: Poll interval while reads are blocked (the wait ends early at the resume time).
DEFAULT_PAUSE_POLL_S = 30.0
ACTIVE_WINDOW_ENV = "TOTALRECLAW_PENDING_DRAIN_ACTIVE_WINDOW_SECONDS"
DEFAULT_ACTIVE_WINDOW_S = 20.0
REQUEUE_SLEEP_ENV = "TOTALRECLAW_PENDING_DRAIN_RETRY_SECONDS"
DEFAULT_REQUEUE_SLEEP_S = 60.0
DEFAULT_MAX_REQUEUE_RETRIES = 5

#: Queues whose user was told that conversations wait for a working model; one
#: notice per process, again after a batch landed.
_told_waiting = False


def _push_dropped(state) -> None:
    notice = take_dropped_notice()
    if notice:
        state.push_quota_notice(notice)


def _hand_over(batch_state, live_state, announced: bool) -> None:
    """Give the live session what the batch's run had to tell the user: the
    batch state is a copy that nobody reads. *announced*: whether a used-up
    write quota had been told before the run."""
    from totalreclaw.agent.write_quota import WRITE_REFUSED_PREFIX

    now = getattr(live_state, "_write_quota_announced", announced)
    after = getattr(batch_state, "_write_quota_announced", announced)
    said = getattr(batch_state, "_quota_warning", None)
    if isinstance(said, str) and said:
        parts = said.split("\n\n")
        if now is True and announced is False:  # the live chat told it meanwhile
            parts = [p for p in parts if not p.startswith(WRITE_REFUSED_PREFIX)]
        # One by one, so that what is already waiting is not said twice.
        for part in reversed(parts):
            live_state.push_quota_notice(part)
    if isinstance(after, bool) and after is not announced and now is announced:
        live_state._write_quota_announced = after


def tell_waiting(state) -> None:
    """Say once that queued conversations wait for a working model (#1063)."""
    global _told_waiting
    if _told_waiting:
        return
    _told_waiting = True
    text = (
        "TotalReclaw: earlier conversations wait for automatic memory extraction, because "
        "the extraction model could not be used (no model set, or the call failed). They "
        "are kept and tried again later."
    )
    try:
        push = getattr(state, "push_quota_notice", None)
        if callable(push):
            push(text)
        else:
            state.set_quota_warning(text)
    except Exception:
        pass


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if raw:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return default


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
    # ``_session_id`` stays the live session's: a legacy record without a session
    # id is then tagged with it, as the inline drain did; a record with one
    # overrides it for its own facts.
    st._turn_count = 0
    st._quota_warning = None
    st._extraction_deferred = False
    st._extraction_outage_streak = 0
    st._extraction_cut_off_streak = 0
    st._extraction_requeued = False
    st._extraction_works = None
    st._extraction_llm_cut_off = False
    st._extraction_give_back = None
    st._extraction_answered = False
    st._extraction_countable = False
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


def _seconds_since_activity(live_state) -> Optional[float]:
    """Seconds since the live session last saw a turn, ``None`` when unknown
    (never active, or a state without the field)."""
    last = getattr(live_state, "_last_activity", None)
    if not isinstance(last, (int, float)) or isinstance(last, bool) or last <= 0:
        return None
    return max(0.0, time.monotonic() - last)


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
        active_window_s: Optional[float] = None,
        requeue_sleep_s: Optional[float] = None,
        max_requeue_retries: int = DEFAULT_MAX_REQUEUE_RETRIES,
    ) -> None:
        self._gap_s = gap_s
        self._pause_poll_s = pause_poll_s
        self._active_window_s = active_window_s
        self._requeue_sleep_s = requeue_sleep_s
        self._max_requeue_retries = max_requeue_retries
        self._lock = threading.Lock()
        self._thread: Optional[threading.Thread] = None
        self._wake = False
        self._stop = threading.Event()
        self._claim = None
        self._at_exit = False

    # ---- control ----------------------------------------------------

    def start(self, live_state) -> bool:
        """Start the worker thread if none runs (idempotent). ``False`` when it
        cannot start (disabled, or the interpreter is shutting down)."""
        if not worker_enabled() or sys.is_finalizing():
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
            if not self._at_exit:
                self._at_exit = True
                atexit.register(self._give_back)
            return True

    def _give_back(self) -> None:
        """A normal exit in the middle of a batch is not a crash."""
        claim, self._claim = self._claim, None
        if claim:
            release_record(claim[0], vault=claim[1])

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
        from totalreclaw.agent.lifecycle import _local_vault, _owner_addresses

        gap = _env_gap() if self._gap_s is None else self._gap_s
        window = (
            _env_float(ACTIVE_WINDOW_ENV, DEFAULT_ACTIVE_WINDOW_S)
            if self._active_window_s is None else self._active_window_s
        )
        retry_s = (
            _env_float(REQUEUE_SLEEP_ENV, DEFAULT_REQUEUE_SLEEP_S)
            if self._requeue_sleep_s is None else self._requeue_sleep_s
        )
        retries = 0
        landed = 0
        first = True
        refused: list[str] = []  # batches the model refused in this run
        countable: list[str] = []  # of those, the refusals that are about the text
        answered = False  # a model answered for another batch
        in_a_row = 0
        try:
            while not self._stop.is_set():
                client = live_state.get_client()
                owners = _owner_addresses(live_state) if client is not None else []
                if not owners or not has_pending(owners, vault=_local_vault(live_state)):
                    break
                wait = _blocked_for(client)
                if wait is not None:
                    if self._stop.wait(min(wait, self._pause_poll_s)):
                        break
                    continue
                if not first and self._stop.wait(gap):
                    break
                # Drain between turns: no new batch while the user is active.
                idle = _seconds_since_activity(live_state)
                if idle is not None and idle < window:
                    if self._stop.wait(min(window - idle + 0.05, self._pause_poll_s)):
                        break
                    continue
                first = False
                outcome = self._drain_one(live_state, owners, skip=refused)
                if outcome is None:
                    break
                n, ok, why, token = outcome
                landed += n
                if ok:
                    answered = answered or self._last_answered
                elif self._last_countable:
                    countable.append(token)
                if why in REFUSALS:
                    # Maybe that conversation only: go on with the next one.
                    refused.append(token)
                    in_a_row += 1
                    if in_a_row >= REFUSED_IN_A_ROW:
                        break
                    continue
                if ok:
                    in_a_row = 0
                if why is not None and why != "outage":
                    break  # no working model: the batches stay queued
                if not ok:
                    # Queued again (reads paused, LLM outage): wait and retry,
                    # a bounded number of times per run.
                    retries += 1
                    if retries > self._max_requeue_retries:
                        logger.info("pending-extract: giving up for now after %d retries", retries - 1)
                        break
                    if self._stop.wait(retry_s):
                        break
        except Exception as exc:  # noqa: BLE001 - best effort, the journal keeps the batch
            logger.warning("TotalReclaw: pending-drain worker stopped: %s", exc)
        finally:
            if answered:
                for token in countable:
                    count_refusal(token, vault=_local_vault(live_state))
            if landed:
                self._notify(live_state, landed)
        return landed

    def _drain_one(
        self, live_state, owners, skip: tuple = (),
    ) -> Optional[tuple[int, bool, Optional[str], str]]:
        """Take the oldest batch and extract it on a dedicated state.
        ``None`` when nothing outside ``skip`` is waiting; else
        ``(landed, ok, why, token)`` where
        ``ok`` is False when the batch is still queued (reads paused, no working
        model) and ``why`` is the model's outcome when that is the reason."""
        from totalreclaw.agent.lifecycle import _local_vault
        from totalreclaw.hermes import hooks

        vault = _local_vault(live_state)
        batches = claim_pending(owners, limit=1, vault=vault, skip=skip)
        if not batches:
            return None
        token = batches[0]["token"]
        wstate = make_worker_state(live_state)
        self._claim = (batches[0]["token"], vault)
        announced = getattr(wstate, "_write_quota_announced", False)
        try:
            landed = hooks._drain_batches(wstate, batches)
        finally:
            self._claim = None
            _hand_over(wstate, live_state, announced)
            try:
                wstate.clear_messages()
            except Exception:
                pass
        self._last_answered = getattr(wstate, "_extraction_answered", False) is True
        self._last_countable = getattr(wstate, "_extraction_countable", False) is True
        why = getattr(wstate, "_extraction_give_back", None)
        why = why if isinstance(why, str) else None
        ok = why is None and getattr(wstate, "_extraction_requeued", False) is not True
        if why is not None:
            tell_waiting(live_state)
        elif landed:
            global _told_waiting
            _told_waiting = False
        # ``totalreclaw_remember`` asks the live state whether extraction works.
        if isinstance(wstate._extraction_works, bool):
            live_state._extraction_works = wstate._extraction_works
        _push_dropped(live_state)
        left, oldest = pending_summary(owners, vault=vault)
        logger.info(
            "pending-extract: drained 1, %d left, oldest %dm", left, _oldest_minutes(oldest),
        )
        return landed, ok, why, token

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
    from ..agent.llm_client import several_profiles

    if several_profiles():
        return True  # nothing is drained: no profile's provider is certain
    return _WORKER.start(live_state)
