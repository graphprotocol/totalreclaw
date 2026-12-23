"""The per-account write lock is shared by two event loops (#989).

Hermes runs tool calls on its own event loop. Background writes (extraction,
retry queue, session summaries) run on the plugin's loop. Both must wait for
each other, and a write that gives up must be queued, not lost.

The real client and the real lock run on the fake ERC-4337 world.
"""
from __future__ import annotations

import asyncio
import threading
import time
from unittest.mock import patch

import pytest

import totalreclaw.userop as userop
from totalreclaw.agent import lifecycle
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.hermes.state import PluginState
from tests.test_callers_maybe_stored_646_650 import SA, _fact, stack  # noqa: F401

_HOLD_S = 0.2   # real seconds each write keeps the lock


class _Loop:
    """One event loop on its own thread, like the host's and the plugin's."""

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()

    def submit(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop)

    def close(self) -> None:
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)
        self.loop.close()


def _wait_until(cond) -> None:
    end = time.monotonic() + 10
    while not cond():
        assert time.monotonic() < end, "timed out waiting for a write"
        time.sleep(0.002)


@pytest.fixture
def two_loops(stack, monkeypatch):  # noqa: F811
    w, client, _ = stack

    async def _sleep(s: float) -> None:
        await asyncio.sleep(0.002)     # a real pause, so the other thread runs
        w.advance(max(s, 0.0))

    monkeypatch.setattr(userop, "_sleep", _sleep)
    order: list[str] = []              # who got the lock, in order
    settle = userop._settle_pending    # the first step of every write under the lock

    async def _slow_settle(*args, **kwargs):
        order.append(threading.current_thread().name)
        await asyncio.sleep(_HOLD_S)
        return await settle(*args, **kwargs)

    monkeypatch.setattr(userop, "_settle_pending", _slow_settle)
    plugin, tool = _Loop(), _Loop()
    plugin.thread.name, tool.thread.name = "background", "tool"
    yield client, order, plugin, tool
    plugin.close()
    tool.close()


def _three_groups(client):
    return client.remember_batch([_fact(f"note {i}") for i in range(31)], deadline_s=60)


def test_tool_write_waits_for_the_running_group(two_loops):
    """The background write holds the lock first; the tool is the first waiter."""
    client, order, plugin, tool = two_loops
    batch = plugin.submit(_three_groups(client))
    _wait_until(lambda: len(order) == 1)
    single = tool.submit(client.remember("from a tool", deadline_s=60))

    assert single.result(30)
    ids = batch.result(30)
    assert len(ids) == 31 and all(ids.batch_results)
    assert order == ["background", "tool", "background", "background"]


def test_background_write_waits_first_then_a_tool_write(two_loops):
    """A tool write holds the lock first; the background write is the first
    waiter, and a later tool write waits for the running group only."""
    client, order, plugin, tool = two_loops
    first = tool.submit(client.remember("first from a tool", deadline_s=60))
    _wait_until(lambda: len(order) == 1)
    batch = plugin.submit(_three_groups(client))
    _wait_until(lambda: len(order) == 2)
    second = tool.submit(client.remember("second from a tool", deadline_s=60))

    assert first.result(30) and second.result(30)
    ids = batch.result(30)
    assert len(ids) == 31 and all(ids.batch_results)
    assert order == ["tool", "background", "tool", "background", "background"]


def test_extraction_queues_facts_when_the_account_stays_busy(stack, monkeypatch):  # noqa: F811
    """AccountBusyError means nothing was sent, so extraction queues the facts."""
    w, client, _ = stack
    facts = [
        ExtractedFact(text=f"user likes thing {i}", type="claim", importance=7,
                      action="ADD", confidence=0.9, source="user", scope="unspecified")
        for i in range(2)
    ]

    async def _extract(*args, **kwargs):
        return facts

    async def _same(found, *args, **kwargs):
        return found

    lock = asyncio.run(userop._get_sender_lock(SA))
    assert asyncio.run(lock.acquire(0))        # another write never finishes
    state = PluginState()
    state._client = client
    state.add_message("user", "I like thing 0 and thing 1")
    state.add_message("assistant", "Got it")
    with patch.object(lifecycle, "extract_facts_llm", new=_extract), \
         patch.object(lifecycle, "detect_and_resolve_contradictions", new=_same):
        stored = lifecycle.auto_extract(state)
    lock.release()

    assert not stored and w.send_count == 0
    queued = client.pending_store._load()
    assert sorted(e["reason"] for e in queued) == ["not_sent", "not_sent"]


def test_a_cancelled_or_timed_out_waiter_leaves_the_lock_usable():
    """No lock is lost and nobody keeps standing back for a waiter that left."""

    async def _run() -> None:
        lock = userop.AccountLock()
        assert await lock.acquire(0)
        assert not await lock.acquire(0.1)
        waiter = asyncio.create_task(lock.acquire(10))
        await asyncio.sleep(0.01)
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        lock.release()
        assert await lock.acquire(0) and lock._waiting == 0
        lock.release()

    asyncio.run(_run())
