"""The pending-extract queue shrinks in the background (internal #835).

No network and no LLM: extraction is a stub, the queue is a temp file, and the
worker gap / pause poll are injected so nothing sleeps for long.
"""
from __future__ import annotations

import asyncio
import os
import threading
import time
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from totalreclaw import read_backoff
from totalreclaw.agent import lifecycle, pending_drain
from totalreclaw.agent.loop_runner import get_sync_loop_runner, run_sync
from totalreclaw.hermes import drain_worker, hooks
from totalreclaw.hermes.drain_worker import DrainWorker
from totalreclaw.hermes.state import PluginState

from tests.conftest import QUEUE_VAULT, queue_file, queue_text  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")

OWNER = "0xabc0000000000000000000000000000000000001"
NOTE = "TotalReclaw: caught up on auto-extraction for {n} message(s) deferred from a prior CLI session."


class FakeClock:
    def __init__(self) -> None:
        self.t = 100.0

    def __call__(self) -> float:
        return self.t


@pytest.fixture(autouse=True)
def env(tmp_path, monkeypatch):
    path = tmp_path / "pending.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: path)
    monkeypatch.setattr(hooks, "_clock", FakeClock())
    monkeypatch.setattr(hooks, "_stage_seconds", {})
    monkeypatch.setenv(hooks._STAGE_ESTIMATE_ENV, "12")
    monkeypatch.setenv(hooks._FINALIZE_BUDGET_ENV, "8")
    monkeypatch.setattr(hooks, "_owner_address", lambda st: OWNER)
    monkeypatch.setattr(hooks, "_owner_addresses", lambda st: [OWNER])
    monkeypatch.setattr(lifecycle, "_owner_address", lambda st: OWNER)
    monkeypatch.setattr(lifecycle, "_owner_addresses", lambda st: [OWNER])
    monkeypatch.setattr(hooks, "_get_hermes_llm_config", lambda: None)
    monkeypatch.setattr(read_backoff, "current", lambda: None)
    yield path


def _state(*contents: str) -> PluginState:
    with patch.dict(os.environ, {}, clear=True):
        with patch.object(Path, "exists", return_value=False):
            st = PluginState()
    st._client = MagicMock()
    st.start_session(external_id="s1")
    for c in contents:
        st.add_message("user", c)
        st.add_message("assistant", "ok")
    return st


def _finalize(st: PluginState) -> None:
    hooks.on_session_finalize(st, session_id="s1", reason="cli_close")


def _journal_backlog(monkeypatch, n: int) -> None:
    """n finalize calls, each over budget, so each journals one batch."""
    monkeypatch.setenv(drain_worker.DISABLE_ENV, "off")  # no worker while we fill
    for i in range(n):
        _finalize(_state(f"turn-{i}"))
    monkeypatch.delenv(drain_worker.DISABLE_ENV)


class Extract:
    """Stub of ``lifecycle.auto_extract`` for the drained batches."""

    def __init__(self, delay: float = 0.0):
        self.delay = delay
        self.calls: list[dict] = []

    def __call__(self, state, mode="turn", llm_config=None, session_id_override=None, source_at=None, **kw):
        texts = [m["content"] for m in state.get_unprocessed_messages()]
        self.calls.append({"texts": texts, "source_at": source_at, "state": state})
        if self.delay:
            time.sleep(self.delay)
        state.mark_messages_processed()
        return ["fact"]


def _worker(**kw) -> DrainWorker:
    kw.setdefault("gap_s", 0.0)
    kw.setdefault("pause_poll_s", 0.01)
    kw.setdefault("active_window_s", 0.0)
    kw.setdefault("requeue_sleep_s", 0.0)
    return DrainWorker(**kw)


# ------------------------------------------------------------------ backlog


def test_backlog_clears_in_arrival_order_exactly_once(env, monkeypatch):
    _journal_backlog(monkeypatch, 12)
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 12
    extract = Extract(delay=0.01)
    monkeypatch.setattr(hooks, "_auto_extract", extract)

    live = _state()
    w = _worker()
    assert w.start(live) is True
    assert w.join(20)

    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0
    firsts = [c["texts"][0] for c in extract.calls]
    assert firsts == [f"turn-{i}" for i in range(12)]
    assert all(c["source_at"] for c in extract.calls)  # #834 plumbing reaches extraction
    assert live.get_quota_warning() == NOTE.format(n=24)


def test_session_start_hands_off_to_the_worker_and_does_not_extract_inline(env, monkeypatch):
    _journal_backlog(monkeypatch, 3)
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    started: list = []
    monkeypatch.setattr(hooks, "_start_drain_worker", lambda st: started.append(st) or True)
    st = _state()
    with patch.object(hooks, "_maybe_reconfigure_from_disk"), patch.object(hooks, "_eager_account_register"):
        hooks.on_session_start(st, session_id="s2")
    assert started == [st]
    assert extract.calls == []  # nothing extracted inline
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 3


def test_inline_drain_remains_when_the_worker_cannot_start(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setenv(drain_worker.DISABLE_ENV, "off")
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    st = _state()
    with patch.object(hooks, "_maybe_reconfigure_from_disk"), patch.object(hooks, "_eager_account_register"):
        hooks.on_session_start(st, session_id="s2")
    assert len(extract.calls) == 1
    assert st.get_quota_warning().startswith(NOTE.format(n=2))  # same text as before


def test_finalize_that_journals_wakes_the_worker(env, monkeypatch):
    started: list = []
    monkeypatch.setattr(hooks, "_start_drain_worker", lambda st: started.append(st) or True)
    _finalize(_state("turn-0"))
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 1
    assert len(started) == 1


# ---------------------------------------------------------------- isolation


def test_worker_never_touches_the_live_buffer(env, monkeypatch):
    _journal_backlog(monkeypatch, 2)
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    live = _state("live-1", "live-2")
    before_msgs = list(live.get_all_messages())
    before_unprocessed = list(live.get_unprocessed_messages())
    before_idx = live._last_processed_idx

    _worker().run_until_idle(live)

    assert live.get_all_messages() == before_msgs
    assert live.get_unprocessed_messages() == before_unprocessed
    assert live._last_processed_idx == before_idx
    assert all(c["state"] is not live for c in extract.calls)
    assert all(not any(t.startswith("live-") for t in c["texts"]) for c in extract.calls)


# --------------------------------------------------------------------- lock


def test_worker_and_live_extraction_never_overlap(env, monkeypatch):
    _journal_backlog(monkeypatch, 4)
    active = [0]
    peak = [0]
    guard = threading.Lock()

    def inner(state, mode, llm_config, messages, max_facts, client, stored_texts):
        with guard:
            active[0] += 1
            peak[0] = max(peak[0], active[0])
        time.sleep(0.03)
        state.mark_messages_processed()
        with guard:
            active[0] -= 1
        return []

    monkeypatch.setattr(lifecycle, "_auto_extract_inner", inner)
    live = _state()
    w = _worker()
    w.start(live)
    for _ in range(5):
        live.add_message("user", "live turn")
        lifecycle.auto_extract(live, mode="turn")
    assert w.join(20)
    assert peak[0] == 1
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0


# --------------------------------------------------------------- read pause


def test_nothing_drains_while_reads_are_backed_off(env, monkeypatch):
    _journal_backlog(monkeypatch, 3)
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    monkeypatch.setattr(
        read_backoff, "current", lambda: read_backoff.Backoff(label="HTTP 502", delay_s=60.0, remaining_s=60.0),
    )
    w = _worker()
    w.start(_state())
    time.sleep(0.15)
    assert extract.calls == []
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 3
    assert w.is_running()  # waiting, not exited

    monkeypatch.setattr(read_backoff, "current", lambda: None)  # backoff over
    assert w.join(20)
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0
    assert len(extract.calls) == 3


def _requeueing_extract(calls, fail_times):
    """Stub that queues the batch again (like a paused read / LLM outage) the
    first ``fail_times`` times it is called."""

    def fake(state, mode="turn", llm_config=None, session_id_override=None, source_at=None, **kw):
        calls.append(1)
        msgs = list(state.get_unprocessed_messages())
        if len(calls) <= fail_times:
            pending_drain.enqueue_messages(
                OWNER, msgs, session_id=session_id_override, attempts=len(calls), source_at=source_at, vault=QUEUE_VAULT
            )
            state._extraction_requeued = True
            state.mark_messages_processed()
            return []
        state.mark_messages_processed()
        return ["fact"]

    return fake


def test_a_requeued_batch_is_retried_after_a_pause_then_drains(env, monkeypatch):
    _journal_backlog(monkeypatch, 3)
    calls: list = []
    monkeypatch.setattr(hooks, "_auto_extract", _requeueing_extract(calls, fail_times=2))
    live = _state()
    _worker().run_until_idle(live)
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0  # did not stop at the first requeue
    assert len(calls) == 5  # 2 requeued tries + 3 batches
    assert live.get_quota_warning() == NOTE.format(n=6)  # only landed batches counted


def test_retries_per_run_are_bounded(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    calls: list = []
    monkeypatch.setattr(hooks, "_auto_extract", _requeueing_extract(calls, fail_times=10_000))
    live = _state()
    _worker(max_requeue_retries=3).run_until_idle(live)
    assert len(calls) == 4  # first try + 3 retries, then it leaves the batch queued
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 1
    assert live.get_quota_warning() is None  # nothing landed, no false note


def test_interpreter_shutdown_requeue_is_not_counted_as_landed(env, monkeypatch):
    from totalreclaw.agent.loop_runner import InterpreterShutdownError

    _journal_backlog(monkeypatch, 1)

    def inner(*a, **k):
        raise InterpreterShutdownError("cannot schedule new futures after interpreter shutdown")

    monkeypatch.setattr(lifecycle, "_auto_extract_inner", inner)
    live = _state()
    assert _worker(max_requeue_retries=0).run_until_idle(live) == 0
    assert live.get_quota_warning() is None
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 1  # still queued, nothing lost


def test_worker_does_not_start_while_the_interpreter_is_finalizing(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setattr(drain_worker.sys, "is_finalizing", lambda: True)
    assert _worker().start(_state()) is False


def test_legacy_record_without_session_id_is_tagged_with_the_live_session(env, monkeypatch):
    pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": "old"}], vault=QUEUE_VAULT)  # no session id
    pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": "new"}], session_id="s-orig", vault=QUEUE_VAULT)
    seen: list = []

    def fake(state, mode="turn", llm_config=None, session_id_override=None, source_at=None, **kw):
        seen.append((state.get_unprocessed_messages()[0]["content"], session_id_override, state.session_id))
        state.mark_messages_processed()
        return []

    monkeypatch.setattr(hooks, "_auto_extract", fake)
    live = _state()
    live_sid = live.session_id
    _worker().run_until_idle(live)
    by = {c: (ov, sid) for c, ov, sid in seen}
    assert by["old"] == (None, live_sid)  # falls back to the live/draining session
    assert by["new"][0] == "s-orig"  # an own session id still wins


def test_push_quota_notice_is_thread_safe():
    st = _state()
    threads = [
        threading.Thread(target=lambda i=i: st.push_quota_notice(f"note-{i}")) for i in range(50)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    warning = st.get_quota_warning()
    assert all(f"note-{i}" in warning for i in range(50))  # none lost


# ----------------------------------------------- live priority + activity


def _blocking_inner(live, entered, release):
    def inner(state, mode, llm_config, messages, max_facts, client, stored_texts):
        if state is not live:
            entered.set()
            assert release.wait(10)
        state.mark_messages_processed()
        return []

    return inner


def test_live_extraction_does_not_stall_on_a_busy_worker(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setenv(lifecycle.LIVE_LOCK_TIMEOUT_ENV, "0.2")
    live = _state()
    entered, release = threading.Event(), threading.Event()
    monkeypatch.setattr(lifecycle, "_auto_extract_inner", _blocking_inner(live, entered, release))
    w = _worker()
    w.start(live)
    assert entered.wait(5)  # the worker holds the lock now

    live.add_message("user", "live turn")
    t0 = time.monotonic()
    assert lifecycle.auto_extract(live, mode="turn") == []
    assert time.monotonic() - t0 < 2.0
    assert live.has_unprocessed_messages()  # deferred, nothing lost
    assert live._extraction_deferred is True

    release.set()
    assert w.join(10)
    lifecycle.auto_extract(live, mode="turn")  # next cycle: extracts
    assert not live.has_unprocessed_messages()


def test_live_finalize_queues_instead_of_losing_messages_when_the_lock_is_busy(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setenv(lifecycle.LIVE_LOCK_TIMEOUT_ENV, "0.1")
    live = _state()
    entered, release = threading.Event(), threading.Event()
    monkeypatch.setattr(lifecycle, "_auto_extract_inner", _blocking_inner(live, entered, release))
    w = _worker()
    w.start(live)
    assert entered.wait(5)
    live.add_message("user", "closing turn")
    with lifecycle.on_paused_policy("queue"):
        assert lifecycle.auto_extract(live, mode="full") == []
    assert not live.has_unprocessed_messages()  # handed to the queue
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) >= 1
    release.set()
    w.join(10)


def test_live_extraction_that_cannot_defer_waits_and_warns(env, monkeypatch, caplog):
    import logging

    _journal_backlog(monkeypatch, 1)
    monkeypatch.setenv(lifecycle.LIVE_LOCK_TIMEOUT_ENV, "0.05")
    live = _state()
    entered, release = threading.Event(), threading.Event()
    monkeypatch.setattr(lifecycle, "_auto_extract_inner", _blocking_inner(live, entered, release))
    w = _worker()
    w.start(live)
    assert entered.wait(5)
    for i in range(lifecycle.DEFER_MAX_MESSAGES + 1):  # over the defer cap
        live.add_message("user", f"secret-content-{i}")
    threading.Timer(0.3, release.set).start()
    with caplog.at_level(logging.WARNING):
        lifecycle.auto_extract(live, mode="turn")  # waits, then extracts
    w.join(10)
    warns = [r.getMessage() for r in caplog.records if "waited" in r.getMessage()]
    assert len(warns) == 1
    assert "could not defer" in warns[0] and "defer cap" in warns[0]
    assert "secret-content" not in warns[0]  # no message content
    assert not live.has_unprocessed_messages()


def test_worker_waits_while_the_user_is_active(env, monkeypatch):
    _journal_backlog(monkeypatch, 2)
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    live = _state()
    live._last_activity = time.monotonic()  # a turn just happened
    w = _worker(active_window_s=30.0)
    w.start(live)
    time.sleep(0.15)
    assert extract.calls == [] and pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 2
    live._last_activity = time.monotonic() - 60  # idle
    assert w.join(10)
    assert len(extract.calls) == 2


# ------------------------------------------------------ session id scoping


def test_worker_session_tag_does_not_leak_to_concurrent_live_writes():
    from totalreclaw.relay import RelayClient

    relay = RelayClient(relay_url="http://localhost:1", auth_key_hex="00", session_id="live-sess")
    seen: dict = {}
    inside = threading.Event()
    done = threading.Event()

    def worker():
        with lifecycle._session_scope(relay, "s-A"):
            seen["worker_header"] = relay._base_headers()["X-TotalReclaw-Session"]
            # also through run_sync, like a real extraction
            async def hdr():
                return relay._base_headers()["X-TotalReclaw-Session"]

            seen["worker_via_run_sync"] = run_sync(hdr())
            inside.set()
            assert done.wait(5)

    t = threading.Thread(target=worker)
    t.start()
    assert inside.wait(5)
    # a concurrent explicit write of the live session, while the worker extracts
    async def live_hdr():
        return relay._base_headers()["X-TotalReclaw-Session"]

    seen["live_during"] = run_sync(live_hdr())
    done.set()
    t.join(5)
    assert seen["worker_header"] == "s-A" and seen["worker_via_run_sync"] == "s-A"
    assert seen["live_during"] == "live-sess"
    assert relay._base_headers()["X-TotalReclaw-Session"] == "live-sess"


# -------------------------------------------------------------- cross-process


def test_two_drainers_lose_and_double_nothing(env):
    n = 60
    for i in range(n):
        assert pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"m{i}"}], vault=QUEUE_VAULT)
    seen: list[str] = []
    seen_lock = threading.Lock()

    def drain_loop():
        while True:
            got = pending_drain.drain_pending([OWNER], with_meta=True, limit=1, vault=QUEUE_VAULT)
            if not got:
                return
            with seen_lock:
                seen.append(got[0]["messages"][0]["content"])

    threads = [threading.Thread(target=drain_loop) for _ in range(4)]
    extra = threading.Thread(
        target=lambda: [
            pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"late{i}"}], vault=QUEUE_VAULT) for i in range(20)
        ]
    )
    for t in threads:
        t.start()
    extra.start()
    for t in threads + [extra]:
        t.join(30)
    rest = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)  # enqueued after the drainers quit
    seen.extend(b["messages"][0]["content"] for b in rest)
    expected = {f"m{i}" for i in range(n)} | {f"late{i}" for i in range(20)}
    assert sorted(seen) == sorted(expected)  # none lost, none doubled


def test_drain_limit_keeps_order_of_the_rest(env):
    for i in range(4):
        pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"m{i}"}], vault=QUEUE_VAULT)
    pending_drain.enqueue_messages("0xother", [{"role": "user", "content": "x"}], vault=QUEUE_VAULT)
    (first,) = pending_drain.drain_pending([OWNER], with_meta=True, limit=1, vault=QUEUE_VAULT)
    assert first["messages"][0]["content"] == "m0"
    rest = pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)
    assert [b["messages"][0]["content"] for b in rest] == ["m1", "m2", "m3"]
    assert pending_drain.count_pending(["0xother"], vault=QUEUE_VAULT) == 1


# -------------------------------------------------------------- kill safety


class Killed(BaseException):
    pass


def test_kill_mid_batch_leaves_the_batch_queued(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)

    def die(state, **kw):
        raise Killed()

    monkeypatch.setattr(hooks, "_auto_extract", die)
    with pytest.raises(Killed):
        _worker().run_until_idle(_state())
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 1  # the journal record survived

    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    _worker().run_until_idle(_state())
    assert [c["texts"][0] for c in extract.calls] == ["turn-0"]
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0


# ------------------------------------------------------------ run_sync / log


def test_run_sync_is_safe_from_many_threads():
    runner = get_sync_loop_runner()
    loop_threads: set[str] = set()
    results: dict[int, int] = {}

    async def work(i):
        loop_threads.add(threading.current_thread().name)
        await asyncio.sleep(0.005)
        return i * 2

    def call(i):
        for k in range(10):
            assert run_sync(work(i * 100 + k)) == (i * 100 + k) * 2
        results[i] = 1

    threads = [threading.Thread(target=call, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert len(results) == 8
    assert loop_threads == {"totalreclaw-sync-loop"}  # one loop, never the caller's thread
    assert get_sync_loop_runner() is runner


def test_worker_logs_queue_state(env, monkeypatch, caplog):
    _journal_backlog(monkeypatch, 2)
    monkeypatch.setattr(hooks, "_auto_extract", Extract())
    import logging

    with caplog.at_level(logging.INFO):
        _worker().run_until_idle(_state())
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("pending-extract:")]
    assert lines[0].startswith("pending-extract: drained 1, 1 left, oldest ")
    assert lines[1].startswith("pending-extract: drained 1, 0 left, oldest ")
    assert lines[0].endswith("m")


# ------------------------------------------------ what the worker says and keeps


class Says(Extract):
    """A drained batch whose run has something to tell the user."""

    def __init__(self, say):
        super().__init__()
        self.say = say

    def __call__(self, state, *a, **kw):
        self.say(state)
        return super().__call__(state, *a, **kw)


def test_every_notice_of_a_drained_batch_reaches_the_live_session(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)

    def say(st):
        st.announce_write_quota("QUOTA USED UP")
        st.push_quota_notice("DROPPED AFTER 5 TRIES")

    monkeypatch.setattr(hooks, "_auto_extract", Says(say))
    live = _state()
    _worker().run_until_idle(live)

    told = live.get_quota_warning()
    assert "QUOTA USED UP" in told and "DROPPED AFTER 5 TRIES" in told
    assert live.write_quota_announced is True  # not said again by the live session


def test_writes_that_work_again_in_the_worker_are_told_and_reset_the_mark(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)

    def say(st):
        assert st.write_quota_announced is True
        st.push_quota_notice("SAVING WORKS AGAIN")
        st.reset_write_quota_announcement()

    monkeypatch.setattr(hooks, "_auto_extract", Says(say))
    live = _state()
    live.mark_write_quota_announced()
    _worker().run_until_idle(live)

    assert "SAVING WORKS AGAIN" in live.get_quota_warning()
    assert live.write_quota_announced is False


def test_a_drained_batch_with_a_late_dropped_fact_is_read_again(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)

    class Late(Extract):
        def __call__(self, state, *a, **kw):
            if not self.calls:  # the first run dropped a fact and marked nothing
                self.calls.append({})
                state._extraction_late_dropped = True
                return []
            return super().__call__(state, *a, **kw)

    extract = Late()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    _worker().run_until_idle(_state())

    assert len(extract.calls) == 2 and extract.calls[1]["texts"][0] == "turn-0"
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0


class AlwaysLate(Extract):
    """Every run drops a fact at the last check, for the batches in *which*."""

    def __init__(self, times: int, which: str = ""):
        super().__init__()
        self.times, self.which = times, which

    def __call__(self, state, *a, **kw):
        texts = [m["content"] for m in state.get_unprocessed_messages()]
        if self.which in texts[0] and self.times > 0:
            self.times -= 1
            self.calls.append({"texts": texts})
            state._extraction_late_dropped = True
            return []
        return super().__call__(state, *a, **kw)


def test_a_batch_read_again_gets_one_session_summary(env, monkeypatch):
    """The first process ends before the re-read, the next one finishes it."""
    pending_drain.enqueue_messages(
        OWNER, [{"role": "user", "content": "turn-0"}], session_id="s-c", crystal=True, vault=QUEUE_VAULT)
    summaries: list = []
    monkeypatch.setattr(hooks, "_session_debrief", lambda *a, **k: summaries.append(k))
    monkeypatch.setattr(hooks, "_auto_extract", AlwaysLate(times=1))

    for _ in range(2):
        hooks._deferred_crystals_done.clear()  # a new process has none
        _worker(max_requeue_retries=0).run_until_idle(_state())

    assert len(summaries) == 1
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0


def test_a_batch_is_read_again_three_times_at_most_with_a_wait(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    extract = AlwaysLate(times=100)
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    live = _state()
    w = _worker(requeue_sleep_s=0.037)
    waits: list = []
    monkeypatch.setattr(w._stop, "wait", lambda s: waits.append(s) or False)

    w.run_until_idle(live)

    assert len(extract.calls) == 4 and waits.count(0.037) == 3
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0
    assert pending_drain.REREAD_NOTICE in live.get_quota_warning()


def test_a_batch_read_again_goes_behind_the_later_ones(env, monkeypatch):
    _journal_backlog(monkeypatch, 2)
    extract = AlwaysLate(times=1, which="turn-0")
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    _worker().run_until_idle(_state())

    assert [c["texts"][0] for c in extract.calls] == ["turn-0", "turn-1", "turn-0"]
    assert pending_drain.count_pending([OWNER], vault=QUEUE_VAULT) == 0


def test_a_notice_the_live_session_already_holds_is_not_said_twice(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)

    def say(st):
        st.push_quota_notice("PIN NOTICE")
        st.push_quota_notice("SENSITIVE NOTICE")

    monkeypatch.setattr(hooks, "_auto_extract", Says(say))
    live = _state()
    live.push_quota_notice("PIN NOTICE")
    _worker().run_until_idle(live)

    told = live.get_quota_warning()
    assert told.count("PIN NOTICE") == 1 and "SENSITIVE NOTICE" in told


def test_a_used_up_quota_told_while_the_batch_ran_is_not_told_again(env, monkeypatch):
    from totalreclaw.agent.write_quota import WRITE_REFUSED_PREFIX

    _journal_backlog(monkeypatch, 1)
    live = _state()

    def say(st):
        live.mark_write_quota_announced()  # a tool of the live chat told it
        st.announce_write_quota(f"{WRITE_REFUSED_PREFIX} more")
        st.push_quota_notice("OTHER")

    monkeypatch.setattr(hooks, "_auto_extract", Says(say))
    _worker().run_until_idle(live)

    told = live.get_quota_warning()
    assert "OTHER" in told and WRITE_REFUSED_PREFIX not in told
    assert live.write_quota_announced is True


def test_an_update_notice_does_not_replace_a_waiting_notice(env, monkeypatch):
    monkeypatch.setattr("totalreclaw.update_notice.maybe_build_update_notice", lambda *a: "NEW VERSION")
    monkeypatch.setattr("totalreclaw.update_notice.mark_notified", lambda: None)
    st = _state()
    st.push_quota_notice("WAITING")
    hooks._maybe_queue_update_notice(st, {"features": {"latest_stable_python": "99.0.0"}})
    assert "WAITING" in st.get_quota_warning() and "NEW VERSION" in st.get_quota_warning()
