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


def _worker() -> DrainWorker:
    return DrainWorker(gap_s=0.0, pause_poll_s=0.01)


# ------------------------------------------------------------------ backlog


def test_backlog_clears_in_arrival_order_exactly_once(env, monkeypatch):
    _journal_backlog(monkeypatch, 12)
    assert pending_drain.count_pending([OWNER]) == 12
    extract = Extract(delay=0.01)
    monkeypatch.setattr(hooks, "_auto_extract", extract)

    live = _state()
    w = _worker()
    assert w.start(live) is True
    assert w.join(20)

    assert pending_drain.count_pending([OWNER]) == 0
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
    assert pending_drain.count_pending([OWNER]) == 3


def test_inline_drain_remains_when_the_worker_cannot_start(env, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setenv(drain_worker.DISABLE_ENV, "off")
    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    st = _state()
    with patch.object(hooks, "_maybe_reconfigure_from_disk"), patch.object(hooks, "_eager_account_register"):
        hooks.on_session_start(st, session_id="s2")
    assert len(extract.calls) == 1
    assert st.get_quota_warning() == NOTE.format(n=2)  # same text as before


def test_finalize_that_journals_wakes_the_worker(env, monkeypatch):
    started: list = []
    monkeypatch.setattr(hooks, "_start_drain_worker", lambda st: started.append(st) or True)
    _finalize(_state("turn-0"))
    assert pending_drain.count_pending([OWNER]) == 1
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
    assert pending_drain.count_pending([OWNER]) == 0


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
    assert pending_drain.count_pending([OWNER]) == 3
    assert w.is_running()  # waiting, not exited

    monkeypatch.setattr(read_backoff, "current", lambda: None)  # backoff over
    assert w.join(20)
    assert pending_drain.count_pending([OWNER]) == 0
    assert len(extract.calls) == 3


def test_a_batch_queued_again_stops_the_worker_instead_of_spinning(env, monkeypatch):
    _journal_backlog(monkeypatch, 2)
    calls = []

    def outage(state, **kw):
        calls.append(1)
        state._extraction_llm_outage = True
        return []

    monkeypatch.setattr(hooks, "_auto_extract", outage)
    w = _worker()
    assert w.run_until_idle(_state()) == 0
    assert len(calls) == 1  # it did not retry the same batch in a loop


# -------------------------------------------------------------- cross-process


def test_two_drainers_lose_and_double_nothing(env):
    n = 60
    for i in range(n):
        assert pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"m{i}"}])
    seen: list[str] = []
    seen_lock = threading.Lock()

    def drain_loop():
        while True:
            got = pending_drain.drain_pending([OWNER], with_meta=True, limit=1)
            if not got:
                return
            with seen_lock:
                seen.append(got[0]["messages"][0]["content"])

    threads = [threading.Thread(target=drain_loop) for _ in range(4)]
    extra = threading.Thread(
        target=lambda: [
            pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"late{i}"}]) for i in range(20)
        ]
    )
    for t in threads:
        t.start()
    extra.start()
    for t in threads + [extra]:
        t.join(30)
    rest = pending_drain.drain_pending([OWNER], with_meta=True)  # enqueued after the drainers quit
    seen.extend(b["messages"][0]["content"] for b in rest)
    expected = {f"m{i}" for i in range(n)} | {f"late{i}" for i in range(20)}
    assert sorted(seen) == sorted(expected)  # none lost, none doubled


def test_drain_limit_keeps_order_of_the_rest(env):
    for i in range(4):
        pending_drain.enqueue_messages(OWNER, [{"role": "user", "content": f"m{i}"}])
    pending_drain.enqueue_messages("0xother", [{"role": "user", "content": "x"}])
    (first,) = pending_drain.drain_pending([OWNER], with_meta=True, limit=1)
    assert first["messages"][0]["content"] == "m0"
    rest = pending_drain.drain_pending([OWNER], with_meta=True)
    assert [b["messages"][0]["content"] for b in rest] == ["m1", "m2", "m3"]
    assert pending_drain.count_pending(["0xother"]) == 1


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
    assert pending_drain.count_pending([OWNER]) == 1  # the journal record survived

    extract = Extract()
    monkeypatch.setattr(hooks, "_auto_extract", extract)
    _worker().run_until_idle(_state())
    assert [c["texts"][0] for c in extract.calls] == ["turn-0"]
    assert pending_drain.count_pending([OWNER]) == 0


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
