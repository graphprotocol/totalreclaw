"""#1063: facts of a batch that surely was not stored are kept for a later try,
and a debrief says when the model could not be reached."""
from __future__ import annotations

import asyncio
import contextlib
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw import userop
from totalreclaw.agent import lifecycle
from totalreclaw.client import BatchStoreError, TotalReclaw
from totalreclaw.userop import UserOpDroppedError, UserOpRevertedError

from tests.test_userop_write_path_646_650 import AA25, deploy, make, many, settle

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
    proven = type(error) is RuntimeError and kept
    if proven:
        error.nothing_sent = True
    err = _batch_of(error)
    # Refused at every build: never sent, so no try is counted.
    assert err.unsent == ([0, 1, 2] if proven else [])
    assert _queued(err, [None] * 3)[1] == (["one", "two", "three"] if kept else [])


def test_an_unclear_error_queues_nothing():
    assert _queued(RuntimeError("timed out"), [None] * 3) == (set(), [])


def test_a_failure_before_any_group_is_queued():
    client = TotalReclaw.__new__(TotalReclaw)
    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock(side_effect=ConnectionError("relay down"))
    with patch("totalreclaw.client.register_writes", side_effect=lambda _l, f: f), \
         patch("totalreclaw.client.ledger_for"), \
         pytest.raises(BatchStoreError) as ei:
        asyncio.run(client.remember_batch([f for _, _, f in CHUNK]))
    assert ei.value.unsent == [0, 1, 2] and ei.value.batch_results == [None] * 3
    assert _queued(ei.value, [None] * 3) == ({0, 1, 2}, ["one", "two", "three"])


@pytest.mark.parametrize("llm", [None, "", RuntimeError("401")])
def test_debrief_says_the_model_could_not_be_reached(llm):
    from totalreclaw.hermes import tools

    state = MagicMock()
    state.get_all_messages.return_value = [{"role": "user", "content": "I moved to Porto last week."}] * 8
    state.copy_of.return_value = state
    state.is_configured.return_value = True
    chat = AsyncMock(side_effect=llm) if isinstance(llm, Exception) else AsyncMock(return_value=llm)
    with patch("totalreclaw.agent.debrief.detect_llm_config", return_value=None if llm is None else object()), \
         patch("totalreclaw.agent.debrief.chat_completion", new=chat), \
         patch.object(lifecycle, "_last_message_time", return_value=None):
        out = json.loads(asyncio.run(tools.debrief({}, state)))
    assert "No model answered" in out["message"] and out["stored"] == 0


def test_a_proof_counts_only_for_its_own_attempt():
    calls = []

    def store(facts, **k):
        calls.append(len(facts))
        if len(facts) == 3:
            error = RuntimeError("UserOperation reverted during simulation")
            error.nothing_sent = True
            raise error
        raise RuntimeError("lost the connection")

    err = _batch_of(store)
    assert len(calls) > 1 and err.not_stored == [] and err.unsent == [] == err.refused


@pytest.mark.parametrize("error, status, arrived", [
    ({"code": -32603, "message": "upstream request timed out"}, None, True),
    ({"code": -32000, "message": "request timeout"}, None, True),
    ({"code": -32000, "message": "unavailable"}, 503, True),
    ({"code": -32000, "message": "rate limited"}, 429, False),
    ({"code": -32500, "message": "reverted during simulation"}, 500, False),
    ({"code": -32603, "message": "AA25 invalid account nonce"}, None, False),
    ({"code": -32000, "message": "sponsorship_call_not_allowed"}, 403, False),
    ({"code": -32000, "message": "context deadline exceeded"}, None, True),
    ({"code": -32000, "message": "context deadline exceeded"}, 400, True),
    ({"code": -32000, "message": "no", "data": {"reason": "sponsorship_check_unavailable"}}, None, False),
    ({"code": -32000, "message": "no", "data": {"reason": "upstream_timeout"}}, None, True),
    ({"code": -32521, "message": "reverted"}, None, False),
    (None, 401, False), (None, 402, False), (None, 403, False), (None, 429, False),
    (None, 404, True), (None, None, True),
])
def test_which_error_answers_can_mean_the_op_arrived(error, status, arrived):
    assert userop._may_have_arrived(error, status) is arrived


@pytest.mark.parametrize("code, message", [
    (-32603, "Internal error: upstream request timed out"), (-32000, "request timeout"),
    (-32000, "context deadline exceeded")])
def test_an_unclear_answer_to_the_send_is_not_sent_again(monkeypatch, code, message):
    w = make(monkeypatch)
    deploy(w)
    real, hit = userop._relay_rpc, []

    async def rpc(http, url, headers, method, params, rpc_id=1):
        answer = await real(http, url, headers, method, params, rpc_id=rpc_id)
        if method == "eth_sendUserOperation" and not hit:
            hit.append(1)
            return {"error": {"code": code, "message": message}}
        return answer

    monkeypatch.setattr(userop, "_relay_rpc", rpc)
    with contextlib.suppress(userop.UserOpAmbiguousError):
        asyncio.run(many([b"a", b"b"]))
    settle(w)
    assert len(w.executed_payloads) == 2


def test_a_batch_refused_at_every_build_has_the_proof(monkeypatch):
    w = make(monkeypatch)
    deploy(w)
    w.sponsor_faults = [AA25] * 50
    with pytest.raises(RuntimeError) as ei:
        asyncio.run(many([b"a", b"b"]))
    assert ei.value.nothing_sent is True and w.send_count == 0


@pytest.mark.parametrize("error", [
    {"code": -32000, "message": "AA23 reverted"},
    {"code": -32501, "message": "rejected by paymaster"},
    {"code": -32000, "message": "not allowed", "data": {"reason": "sponsorship_call_not_allowed"}},
])
def test_a_known_refusal_of_the_send_is_queued_at_once(monkeypatch, error):
    w = make(monkeypatch)
    deploy(w)
    real = userop._relay_rpc

    async def rpc(http, url, headers, method, params, rpc_id=1):
        if method == "eth_sendUserOperation":
            return {"error": error}
        return await real(http, url, headers, method, params, rpc_id=rpc_id)

    monkeypatch.setattr(userop, "_relay_rpc", rpc)
    with pytest.raises(RuntimeError) as ei:
        asyncio.run(many([b"a", b"b"]))
    assert ei.value.nothing_sent is True and not isinstance(ei.value, userop.UserOpAmbiguousError)


def test_an_unknown_answer_for_an_op_that_never_arrived_is_not_dropped(monkeypatch):
    w = make(monkeypatch)
    deploy(w)
    real = userop._relay_rpc

    async def rpc(http, url, headers, method, params, rpc_id=1):
        if method == "eth_sendUserOperation":
            return {"error": {"code": -32000, "message": "something odd"}}
        return await real(http, url, headers, method, params, rpc_id=rpc_id)

    monkeypatch.setattr(userop, "_relay_rpc", rpc)
    # Looked up by its hash and sent again; with no other answer the caller is
    # told that it may be stored, with the hashes to check later.
    with pytest.raises(userop.UserOpAmbiguousError) as ei:
        asyncio.run(many([b"a", b"b", b"c"]))
    settle(w)
    assert ei.value.hashes and len(w.executed_payloads) == 0
    err = _batch_of(ei.value)
    handled, _ = _queued(err, [None] * 3)
    assert handled == {0, 1, 2}
