"""A background import runs although the host runs no loop after the tool call.

Hermes runs an async tool with ``run_until_complete`` on a loop of the tool
thread. A task left on that loop moves only while another tool call runs there,
so an import started from chat could stay at 0 batches for good.
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import totalreclaw.imports.state as ist
from totalreclaw.agent import loop_runner
from totalreclaw.agent.loop_runner import submit_background
from totalreclaw.hermes import import_tools as it
from totalreclaw.hermes import tools
from totalreclaw.hermes.state import PluginState
from totalreclaw.import_adapters import BatchImportResult

ESTIMATE = {"total_chunks": 2, "num_batches": 1, "batch_size": 25, "estimated_minutes": 1}
WHO: contextvars.ContextVar = contextvars.ContextVar("who", default="nobody")


@pytest.fixture(autouse=True)
def _state_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(ist, "IMPORT_STATE_DIR", tmp_path / "import-state")
    monkeypatch.setattr(tools, "_persist_import_memory", AsyncMock())


def _state():
    state = PluginState()
    state._client = MagicMock(eoa_address="0xabc")
    return state


def _done():
    return BatchImportResult(
        success=True, batch_offset=0, batch_size=25, chunks_processed=2,
        total_chunks=2, facts_extracted=2, facts_stored=2, remaining_chunks=0,
        is_complete=True,
    )


class _Engine:
    def __init__(self, hang=False):
        self.hang, self.seen = hang, []

    async def process_batch(self, **_kw):
        self.seen.append((WHO.get(), threading.get_ident()))
        if self.hang:
            await asyncio.Event().wait()
        await asyncio.sleep(0.01)
        return _done()


def _tool_call(coro):
    """One tool call as the host runs it: the loop stops when the call returns."""
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        # Not closed before the test ends, like the host's per-thread loop.
        _LOOPS.append(loop)


_LOOPS: list = []


def _start(engine, import_id, ended):
    async def handler():
        WHO.set("the asker")
        return it._spawn_background_import(
            _state(), engine, "chatgpt", "x", None, import_id, ESTIMATE, on_end=ended.set,
        )

    return json.loads(_tool_call(handler()))


def test_it_completes_with_no_further_tool_call():
    engine, ended = _Engine(), threading.Event()

    assert _start(engine, "bg-1", ended)["status"] == "running"

    assert ended.wait(5), "the import did not run"
    record = ist.read_import_state("bg-1")
    assert (record.status, record.facts_stored) == ("completed", 2)
    # With the caller's context, and not on the thread of the tool call.
    assert [who for who, _ in engine.seen] == ["the asker"]
    assert engine.seen[0][1] != threading.get_ident()


def test_an_old_record_of_a_run_that_is_alive_is_not_called_dead():
    engine, ended = _Engine(hang=True), threading.Event()
    _start(engine, "bg-2", ended)
    for _ in range(500):
        if engine.seen:
            break
        time.sleep(0.01)
    record = ist.read_import_state("bg-2")
    record.last_updated = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
    ist._write_private(ist._state_path("bg-2"), json.dumps(record.__dict__))

    reply = json.loads(_tool_call(tools.import_status({"import_id": "bg-2"}, _state())))

    # Status and lock agree: it runs, and it keeps its lock.
    assert reply["status"] == "running" and not ended.is_set()
    it._BG_TASKS["bg-2"].cancel()
    assert ended.wait(5)
    assert ist.read_import_state("bg-2").status == "failed"


def test_the_lock_is_freed_also_when_the_record_cannot_be_written(monkeypatch):
    def full(*_a):
        raise OSError("disk full")

    monkeypatch.setattr(it, "_fail_running_import", full)
    ended = threading.Event()
    _start(_Engine(), "bg-6", ended)

    assert ended.wait(5), "the lock is still held"


def test_one_cancelled_before_its_first_step_frees_the_lock_too():
    async def block():
        time.sleep(0.3)  # the loop takes no other step

    busy = submit_background(block())
    engine, ended = _Engine(), threading.Event()
    _start(engine, "bg-4", ended)
    it._BG_TASKS["bg-4"].cancel()

    assert ended.wait(5), "the lock is still held"
    busy.result(5)
    assert engine.seen == [] and ist.read_import_state("bg-4").status == "failed"


def test_an_import_that_ends_without_a_result_does_not_stay_running():
    class _Stops(_Engine):
        async def process_batch(self, **_kw):
            raise asyncio.CancelledError

    ended = threading.Event()
    _start(_Stops(), "bg-3", ended)

    assert ended.wait(5)
    record = ist.read_import_state("bg-3")
    assert record.status == "failed" and "resume_id bg-3" in record.errors[-1]


def test_a_process_that_ends_stops_the_loop_and_records_it():
    ended = threading.Event()
    engine = _Engine(hang=True)
    _start(engine, "bg-5", ended)
    for _ in range(500):
        if engine.seen:
            break
        time.sleep(0.01)

    loop_runner._stop_background()  # what atexit runs

    assert ended.is_set() and ist.read_import_state("bg-5").status == "failed"


def _batch_call(results, offset, size=25):
    engine = MagicMock()
    engine.process_batch = AsyncMock(return_value=results)
    state = _state()
    state.get_client = lambda: state._client
    with (
        patch.object(it, "_get_or_create_import_engine", return_value=engine),
        patch.object(it, "_lock_or_refusal", return_value=(lambda: None, None)),
        patch.object(tools, "_disclosure_consent_ok", return_value=True),
        patch.object(tools, "_check_import_tier_gate", AsyncMock(return_value=None)),
    ):
        asyncio.run(tools.import_batch(
            {"source": "chatgpt", "content": "x", "offset": offset,
             "batch_size": size, "import_id": "b1"}, state,
        ))
    return ist.read_import_state("b1")


def test_a_range_run_again_replaces_what_was_left_there():
    def result(offset, **over):
        base = dict(
            success=True, batch_offset=offset, batch_size=25, chunks_processed=25,
            total_chunks=75, facts_extracted=1, facts_stored=1,
            remaining_chunks=max(0, 50 - offset), is_complete=offset == 50,
        )
        return BatchImportResult(**{**base, **over})

    refused = dict(
        chunks_open=13, facts_not_stored=15, not_finished="13 parts are not finished.",
        errors=["a write was refused"], open_conversations=["2026-01-01: a"],
    )
    _batch_call(result(0), 0)
    stopped = _batch_call(result(25, relay_busy=True, **refused), 25)
    again = _batch_call(result(25), 25)
    last = _batch_call(result(50), 50)

    assert (stopped.status, stopped.chunks_open, stopped.facts_not_stored) == ("failed", 38, 15)
    assert (again.status, again.chunks_open, again.errors) == ("running", 0, [])
    assert (last.status, last.chunks_open, last.facts_not_stored, last.errors,
            last.open_conversations) == ("completed", 0, 0, [], [])


def _part(offset, **over):
    base = dict(
        success=True, batch_offset=offset, batch_size=25, chunks_processed=25,
        total_chunks=75, facts_extracted=1, facts_stored=1,
        remaining_chunks=max(0, 50 - offset), is_complete=offset == 50,
    )
    return BatchImportResult(**{**base, **over})


def _refused():
    return dict(
        chunks_open=1, facts_not_stored=1, not_finished="1 part is not finished.",
        errors=["a write was refused"], open_conversations=["2026-01-01: a"],
    )


def test_a_smaller_run_again_does_not_clear_the_whole_range():
    _batch_call(_part(0), 0)
    _batch_call(_part(25, **_refused()), 25)
    _batch_call(_part(25, batch_size=10), 25, 10)
    last = _batch_call(_part(50), 50)

    assert (last.status, last.chunks_open, last.open_conversations) == (
        "failed", 1, ["2026-01-01: a"])
    again = _batch_call(_part(25), 25)
    assert (again.status, again.chunks_open) == ("completed", 0)


def test_a_part_run_again_after_the_last_one_completes_the_import():
    _batch_call(_part(0), 0)
    _batch_call(_part(25, **_refused()), 25)
    assert _batch_call(_part(50), 50).status == "failed"

    again = _batch_call(_part(25), 25)

    assert (again.status, again.chunks_open, again.errors) == ("completed", 0, [])


def _waiting(import_id, **over):
    now = datetime.now(timezone.utc).isoformat()
    ist.write_import_state(ist.ImportState(**{
        "import_id": import_id, "source": "chatgpt", "status": "running",
        "started_at": now, "last_updated": now, "batch_total": 5,
        "errors": [f"{it._PAUSE_LINE} The import goes on by itself at about 15:00."], **over,
    }))


def _status(import_id):
    state = _state()
    state.get_client = lambda: state._client
    return json.loads(asyncio.run(tools.import_status({"import_id": import_id}, state)))


def test_an_import_whose_process_ended_in_a_wait_does_not_read_as_running():
    _waiting("w1")

    reply = _status("w1")

    assert reply["status"] == "failed"
    assert len(reply["errors"]) == 1 and "resume_id" in reply["errors"][0]


def test_an_import_that_another_process_runs_stays_running():
    _waiting("w2")
    release, _ = ist.lock_running_import("chatgpt", "0xabc", "w2")
    try:
        assert _status("w2")["status"] == "running"
    finally:
        release()


def test_the_estimate_holds_the_relay_wait(monkeypatch):
    _waiting("w3")
    release, _ = ist.lock_running_import("chatgpt", "0xabc", "w3")
    monkeypatch.setitem(it._PAUSED_UNTIL, "w3", time.monotonic() + 3240)
    try:
        assert _status("w3")["eta_seconds"] > 3200
    finally:
        release()


def test_another_accounts_running_import_is_not_stopped():
    _waiting("w4")
    release, _ = ist.lock_running_import("chatgpt", "0xother", "w4")
    try:
        assert _status("w4")["status"] == "running"
    finally:
        release()


def test_an_abort_takes_the_wait_line_away():
    _waiting("w5")

    asyncio.run(tools.import_abort({"import_id": "w5"}, _state()))

    record = ist.read_import_state("w5")
    assert (record.status, record.errors) == ("aborted", [])


def test_import_batch_that_goes_on_takes_the_wait_line_away():
    _waiting("b1", status="failed")

    assert _batch_call(_part(25), 25).errors == []


_OTHER_PROCESS = """
import sys, pathlib
import totalreclaw.imports.state as ist
ist.IMPORT_STATE_DIR = pathlib.Path(sys.argv[1])
release, _ = ist.lock_running_import("chatgpt", "0xother", sys.argv[2])
print("held", flush=True)
sys.stdin.read()
"""


def test_a_status_question_does_not_stop_an_import_of_another_process():
    _waiting("p1")
    other = subprocess.Popen(
        [sys.executable, "-c", _OTHER_PROCESS, str(ist.IMPORT_STATE_DIR), "p1"],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
    )
    try:
        assert other.stdout.readline().strip() == "held"
        assert _status("p1")["status"] == "running"
        assert ist.read_import_state("p1").status == "running"
    finally:
        other.kill()  # the process ends without releasing
        other.wait()

    assert _status("p1")["status"] == "failed"


def test_without_file_locks_a_waiting_import_is_left_alone(monkeypatch):
    import fcntl

    _waiting("p2")
    release, _ = ist.lock_running_import("chatgpt", "0xabc", "p2")
    release()

    def none(*_a):
        raise OSError("no locks here")

    monkeypatch.setattr(fcntl, "flock", none)

    assert _status("p2")["status"] == "running"


def test_a_file_that_cannot_be_read_leaves_the_record_as_it_is():
    unread = dict(success=False, total_chunks=0, is_complete=True, errors=["File not found"])
    assert _batch_call(_part(0, **unread), 0) is None  # no record from a first call

    _batch_call(_part(0), 0)
    _batch_call(_part(25, **_refused()), 25)
    before = _batch_call(_part(50), 50)
    after = _batch_call(_part(25, **unread), 25)

    assert after == before and (after.status, after.chunks_open) == ("failed", 1)
