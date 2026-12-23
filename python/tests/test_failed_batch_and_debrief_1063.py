"""#1063: facts of a batch that surely was not stored are kept for a later try,
and a debrief says when the model could not be reached."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.client import BatchStoreError, TotalReclaw
from totalreclaw.userop import UserOpDroppedError, UserOpRevertedError

CHUNK = [(MagicMock(), None, {"text": t}) for t in ("one", "two", "three")]


def _queued(err, results):
    queue = MagicMock()
    queue.add.side_effect = lambda facts, **kw: len(facts)
    with patch.object(lifecycle, "_pending_store", return_value=queue):
        handled = lifecycle._queue_unconfirmed_chunk(MagicMock(), CHUNK, results, err)
    return handled, [f["text"] for c in queue.add.call_args_list for f in c.args[0]]


def _batch_of(error):
    client = TotalReclaw.__new__(TotalReclaw)
    client._ensure_address = client._ensure_registered = AsyncMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._wallet_context = MagicMock()
    client._relay = MagicMock()
    client._data_edge_address = None

    async def unblocked(_ledger, group, store):
        return group, await store(group)

    with patch("totalreclaw.client.register_writes", side_effect=lambda _l, f: f), \
         patch("totalreclaw.client.ledger_for"), \
         patch("totalreclaw.client.store_unblocked", new=unblocked), \
         patch("totalreclaw.client.store_fact_batch", new=AsyncMock(side_effect=error)), \
         pytest.raises(BatchStoreError) as ei:
        asyncio.run(client.remember_batch([f for _, _, f in CHUNK]))
    return ei.value


@pytest.mark.parametrize("error, kept", [
    (RuntimeError("Paymaster sponsorship failed"), True),
    (UserOpRevertedError("reverted"), True),
    (UserOpDroppedError("dropped"), True),
    (RuntimeError("something unclear"), False),
])
def test_facts_of_a_failed_group_are_queued_only_with_proof(error, kept):
    if type(error) is RuntimeError and kept:
        error.nothing_sent = True
    err = _batch_of(error)
    assert _queued(err, [None] * 3)[1] == (["one", "two", "three"] if kept else [])


def test_an_unclear_error_queues_nothing():
    assert _queued(RuntimeError("timed out"), [None] * 3) == (set(), [])


def test_a_failure_before_any_group_is_queued():
    client = TotalReclaw.__new__(TotalReclaw)
    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock(side_effect=ConnectionError("relay down"))
    with patch("totalreclaw.client.register_writes", side_effect=lambda _l, f: f), \
         patch("totalreclaw.client.ledger_for"), \
         pytest.raises(ConnectionError) as ei:
        asyncio.run(client.remember_batch([f for _, _, f in CHUNK]))
    assert _queued(ei.value, [None] * 3) == ({0, 1, 2}, ["one", "two", "three"])


@pytest.mark.parametrize("llm", [None, "", RuntimeError("401")])
def test_debrief_says_the_model_could_not_be_reached(llm):
    from totalreclaw.hermes import tools

    state = MagicMock()
    state.get_all_messages.return_value = [{"role": "user", "content": "I moved to Porto last week."}] * 8
    state.is_configured.return_value = True
    chat = AsyncMock(side_effect=llm) if isinstance(llm, Exception) else AsyncMock(return_value=llm)
    with patch("totalreclaw.agent.debrief.detect_llm_config", return_value=None if llm is None else object()), \
         patch("totalreclaw.agent.debrief.chat_completion", new=chat), \
         patch.object(lifecycle, "_last_message_time", return_value=None):
        out = json.loads(asyncio.run(tools.debrief({}, state)))
    assert "could not be reached" in out["message"] and out["stored"] == 0
