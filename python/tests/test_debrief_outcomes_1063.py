"""#1063: a session summary says what became of it, and the facts of a save that
failed before any send wait without losing a try."""
from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.agent.llm_client import LLMTruncatedError
from totalreclaw.client import BatchStoreError
from totalreclaw.hermes import tools

CRYSTAL = json.dumps({"narrative": "We planned the move to Porto together.", "importance": 8})


def _debrief(reply=CRYSTAL, write=None):
    state = MagicMock()
    state.get_all_messages.return_value = [{"role": "user", "content": "I moved to Porto last week."}] * 8
    state.is_configured.return_value = True
    state.session_id = ""
    client = state.get_client.return_value
    client.remember = AsyncMock(side_effect=write) if write else AsyncMock(return_value="f1")
    chat = AsyncMock(side_effect=reply) if isinstance(reply, Exception) else AsyncMock(return_value=reply)
    with patch("totalreclaw.agent.debrief.detect_llm_config", return_value=object()), \
         patch("totalreclaw.agent.debrief.chat_completion", new=chat), \
         patch.object(lifecycle, "_last_message_time", return_value=None), \
         patch.object(lifecycle, "_forget_ledger", return_value=None):
        return json.loads(asyncio.run(tools.debrief({}, state)))


@pytest.mark.parametrize("reply, write, says", [
    (CRYSTAL, None, "Stored 1"),
    (CRYSTAL, RuntimeError("boom"), "saving the summary failed"),
    ("null", None, "found nothing"),
    (LLMTruncatedError("m", 10), None, "cut off"),
    (RuntimeError("401"), None, "could not be reached"),
])
def test_the_message_is_true_for_what_happened(reply, write, says):
    assert says in _debrief(reply, write)["message"]


def test_every_outcome_has_a_sentence():
    assert set(tools._DEBRIEF_SKIPPED) == set(lifecycle.DEBRIEF_OUTCOMES) - {"stored"}


def test_a_partly_stored_batch_queues_only_what_is_proven_not_stored():
    chunk = [(MagicMock(), None, {"text": t}) for t in ("one", "two", "three", "four")]
    err = BatchStoreError("x", ["f1", None, None, None], unsent=[1], not_stored=[2])
    queue = MagicMock()
    queue.add.side_effect = lambda facts, **kw: len(facts)
    with patch.object(lifecycle, "_pending_store", return_value=queue):
        handled = lifecycle._queue_unconfirmed_chunk(MagicMock(), chunk, err.batch_results, err)
    assert handled == {1, 2}
    assert [f["text"] for c in queue.add.call_args_list for f in c.args[0]] == ["two", "three"]


def test_facts_of_a_save_that_failed_before_any_send_are_stored_by_the_drain(tmp_path, monkeypatch):
    """The same client, so its real write ledger: what was registered for the
    failed save does not stop the drain from sending it."""
    from totalreclaw.agent.pending_store import PendingStoreQueue
    from totalreclaw.client import TotalReclaw

    from tests.test_write_quota_747 import _state

    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    client = TotalReclaw.__new__(TotalReclaw)
    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock(side_effect=ConnectionError("relay down"))
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._wallet_context = MagicMock()
    client._relay = MagicMock()
    client._data_edge_address = None
    client._pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    client.fetch_recent_facts = AsyncMock(return_value=[])
    sent: list[str] = []

    async def store(facts, **k):
        sent.extend(f["text"] for f in facts)
        return [f"id-{len(sent)}-{i}" for i, _ in enumerate(facts)]

    facts = [{"text": "User lives in Porto."}, {"text": "User works at Tidewater."}]
    chunk = [(MagicMock(), None, dict(f)) for f in facts]
    with patch("totalreclaw.client.store_fact_batch", new=store), \
         patch("totalreclaw.embedding.get_embedding", return_value=None):
        with pytest.raises(BatchStoreError) as ei:
            asyncio.run(client.remember_batch([f for _, _, f in chunk]))
        assert lifecycle._queue_unconfirmed_chunk(client, chunk, [None, None], ei.value) == {0, 1}
        client._ensure_registered = AsyncMock()
        assert lifecycle.drain_pending_stores(_state(client), client) == 2
    assert sent == [f["text"] for f in facts] and client.pending_store.count() == 0
