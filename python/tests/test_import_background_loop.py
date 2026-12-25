"""A background import runs although the host runs no loop after the tool call.

Hermes runs an async tool with ``run_until_complete`` on a loop of the tool
thread. A task left on that loop moves only while another tool call runs there,
so an import started from chat could stay at 0 batches for good.
"""
from __future__ import annotations

import asyncio
import contextvars
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock

import pytest

import totalreclaw.imports.state as ist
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


def test_a_record_with_no_progress_is_failed_and_its_lock_freed():
    engine, ended = _Engine(hang=True), threading.Event()
    _start(engine, "bg-2", ended)
    for _ in range(500):
        if engine.seen:
            break
        time.sleep(0.01)
    old = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
    record = ist.read_import_state("bg-2")
    record.last_updated = old
    ist._write_private(ist._state_path("bg-2"), json.dumps(record.__dict__))

    reply = json.loads(_tool_call(tools.import_status({"import_id": "bg-2"}, _state())))

    assert reply["status"] == "failed"
    assert ended.wait(5), "the lock is still held: a retry would be refused"
    assert ist.read_import_state("bg-2").status == "failed"


def test_an_import_that_ends_without_a_result_does_not_stay_running():
    class _Stops(_Engine):
        async def process_batch(self, **_kw):
            raise asyncio.CancelledError

    ended = threading.Event()
    _start(_Stops(), "bg-3", ended)

    assert ended.wait(5)
    record = ist.read_import_state("bg-3")
    assert record.status == "failed" and "resume_id bg-3" in record.errors[-1]
