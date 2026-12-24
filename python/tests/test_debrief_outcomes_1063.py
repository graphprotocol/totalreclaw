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
    state.copy_of.return_value = state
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
    (RuntimeError("401"), None, "No model answered"),
    ("not json at all", None, "could not be read"),
    ("[1]", None, "could not be read"),
    ('{"narrative": "short"}', None, "could not be read"),
])
def test_the_message_is_true_for_what_happened(reply, write, says):
    assert says in _debrief(reply, write)["message"]


@pytest.mark.parametrize("status, text, word", [
    (400, "content filter", "refused"), (400, "credit balance too low", "model"), (503, "busy", "model"),
    (None, "", "refused"),
])
def test_a_refused_text_is_not_a_model_that_is_away(status, text, word):
    from totalreclaw.agent import debrief

    error = RuntimeError(f"HTTP {status}")
    error.response = MagicMock(status_code=status, text=text)
    failures: list = []
    with patch.object(debrief, "detect_llm_config", return_value=object()), \
         patch.object(debrief, "chat_completion", new=AsyncMock(side_effect=[error if status else ""])):
        asyncio.run(debrief.generate_crystal(
            [{"role": "user", "content": "I moved to Porto last week."}] * 8, [], failures=failures))
    assert failures == [word]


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


def _quota(*a, **k):
    from totalreclaw.relay import RelayWriteQuotaExceeded

    raise RelayWriteQuotaExceeded(MagicMock())


def _unconfirmed(*a, **k):
    from totalreclaw.userop import UserOpAmbiguousError

    raise UserOpAmbiguousError("sent", hashes=["0x1"], nonce=1, sent_block=1, fact_ids=["f1"])


@pytest.mark.parametrize("write, says", [
    (_quota, "saving the summary failed"),
    (_unconfirmed, "may or may not be stored"),
])
def test_nothing_is_called_kept_when_the_queue_cannot_take_it(write, says):
    with patch.object(lifecycle, "_pending_store", return_value=None), \
         patch.object(lifecycle, "record_write"), \
         patch.object(lifecycle, "_announce_write_quota"):
        assert says in _debrief(write=write)["message"]


def test_one_word_per_run():
    words: list[str] = []
    state = MagicMock()
    state.is_configured.return_value = False
    lifecycle.session_debrief(state, outcome=words)
    state.is_configured.return_value = True
    state.get_all_messages.return_value = []
    lifecycle.session_debrief(state, outcome=words)
    assert words == ["not_configured", "too_short"]


# -- the drain and its tries -------------------------------------------------


def _queued_client(tmp_path, monkeypatch, refuse):
    """A real client; every build of a group that holds a ``refuse`` fact is refused."""
    from totalreclaw.agent.pending_store import PendingStoreQueue
    from totalreclaw.client import TotalReclaw

    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    client = TotalReclaw.__new__(TotalReclaw)
    client._ensure_address = client._ensure_registered = AsyncMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._wallet_context = MagicMock()
    client._relay = MagicMock()
    client._data_edge_address = None
    client._pending_store = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    client.fetch_recent_facts = AsyncMock(return_value=[])
    sent: list[list[str]] = []

    async def store(facts, **k):
        texts = [f["text"] for f in facts]
        if refuse(texts):
            error = RuntimeError("AA23 reverted")
            error.nothing_sent = True
            raise error
        sent.append(texts)
        return [f"id-{len(sent)}-{i}" for i, _ in enumerate(facts)]

    monkeypatch.setattr("totalreclaw.client.store_fact_batch", store)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda _t: None)
    return client, sent


def test_one_refused_fact_does_not_hold_the_queue(tmp_path, monkeypatch):
    from tests.test_write_quota_747 import _state

    client, sent = _queued_client(tmp_path, monkeypatch, lambda texts: any("Porto" in t for t in texts))
    client.pending_store.add(
        [{"text": "User lives in Porto."}, {"text": "User works at Tidewater."}], reason="not_sent")
    state = _state(client)
    stored = sum(lifecycle.drain_pending_stores(state, client) for _ in range(3))
    assert stored == 1 and sent == [["User works at Tidewater."]]
    entry, = client.pending_store.take(5)
    assert entry["attempts"] == 0 and entry["refusals"] == 3  # young refusals cost no try


def test_an_old_refusal_counts_a_try_a_day_and_ends_in_a_notice(tmp_path, monkeypatch):
    import time

    from tests.test_write_quota_747 import _state

    client, _ = _queued_client(tmp_path, monkeypatch, lambda texts: True)
    client.pending_store.add([{"text": "User lives in Porto."}], reason="not_sent")
    state = _state(client)
    state.push_quota_notice = MagicMock()
    real = time.time
    for day in range(0, 14, 2):
        monkeypatch.setattr(lifecycle.time, "time", lambda day=day: real() + day * 86400)
        lifecycle.drain_pending_stores(state, client)
        lifecycle.drain_pending_stores(state, client)  # the same day: no second try
        if day == 2:
            entry, = client.pending_store.take(5)
            assert entry["attempts"] == 1
            client.pending_store.put_back([entry])
    assert client.pending_store.count() == 0
    assert "were dropped" in state.push_quota_notice.call_args.args[0]


def test_an_unproven_error_for_one_fact_drops_only_that_fact(tmp_path, monkeypatch):
    from tests.test_write_quota_747 import _state

    client, sent = _queued_client(tmp_path, monkeypatch, lambda texts: False)
    real = __import__("totalreclaw.client").client.store_fact_batch

    async def odd(facts, **k):
        if any("Porto" in f["text"] for f in facts):
            raise ValueError("odd fact")
        return await real(facts, **k)

    monkeypatch.setattr("totalreclaw.client.store_fact_batch", odd)
    client.pending_store.add(
        [{"text": "User lives in Porto."}, {"text": "User works at Tidewater."}], reason="not_sent")
    state = _state(client)
    state.push_quota_notice = MagicMock()
    for _ in range(6):
        lifecycle.drain_pending_stores(state, client)
    assert sent == [["User works at Tidewater."]] and client.pending_store.count() == 0


def test_a_read_block_before_any_group_queues_the_facts(tmp_path, monkeypatch):
    import httpx

    from totalreclaw.relay import RelayRateLimited

    client, _ = _queued_client(tmp_path, monkeypatch, lambda texts: False)
    response = httpx.Response(429, request=httpx.Request("POST", "https://relay.invalid"))
    client._ensure_address = AsyncMock(side_effect=RelayRateLimited(response, retry_after_s=60))
    with pytest.raises(RelayRateLimited) as ei:
        asyncio.run(client.remember_batch([f for _, _, f in CHUNK_]))
    assert lifecycle._queue_unconfirmed_chunk(client, CHUNK_, [None] * 2, ei.value) == {0, 1}


CHUNK_ = [(MagicMock(), None, {"text": t}) for t in ("User likes tea.", "User likes rain.")]
