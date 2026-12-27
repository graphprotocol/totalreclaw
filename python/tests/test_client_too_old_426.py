"""HTTP 426: the relay no longer accepts this version (internal#573). Every
path says so; none shows an empty vault."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from totalreclaw import relay
from totalreclaw.agent.recall import auto_recall
from totalreclaw.hermes import tools
from totalreclaw.hermes.state import PluginState

from totalreclaw import userop
from totalreclaw.client import TotalReclaw

SENTENCE = "This version of TotalReclaw is too old. Update it to use your memory."


MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"


@pytest.fixture
def state(monkeypatch, tmp_path):
    """A state whose relay answers 426 on both routes. No request leaves."""
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

    def refused(request: httpx.Request) -> httpx.Response:
        return httpx.Response(426, json={"error_code": "client_unsupported"})

    real = httpx.AsyncClient

    def mocked(*a, **kw):
        kw["transport"] = httpx.MockTransport(refused)
        return real(*a, **kw)

    monkeypatch.setattr(httpx, "AsyncClient", mocked)
    for name, value in (("get_nonce", 5), ("_eth_get_code", "0x01"), ("_eth_block_number", 1000)):
        monkeypatch.setattr(userop, name, AsyncMock(return_value=value))
    client = TotalReclaw(
        recovery_phrase=MNEMONIC,
        server_url="https://relay.example",
        wallet_address="0x2c0cf74b2b76110708ca431796367779e3738250",
    )
    client._registered = True
    client._chain_id_resolved = True
    with patch.dict(os.environ, {}, clear=True), patch.object(Path, "exists", return_value=False):
        plugin_state = PluginState()
    plugin_state._client = client
    return plugin_state


def test_automatic_recall_says_it_once(state):
    first = auto_recall("what do i prefer about databases?", state)
    assert SENTENCE in first and "Update TotalReclaw" in first and "no memories" in first
    assert not auto_recall("and which editor do i use?", state)


@pytest.mark.parametrize("name,args", [
    ("recall", {"query": "database preference"}),
    ("export_all", {}),
    ("remember", {"text": "User prefers PostgreSQL"}),
    ("forget", {"fact_id": "f1"}),
    ("pin", {"fact_id": "f1"}),
])
def test_tools_say_it_and_never_show_an_empty_result(state, name, args):
    out = asyncio.run(getattr(tools, name)(args, state))
    assert SENTENCE in out, out
    body = json.loads(out)
    assert "count" not in body and "memories" not in body and "facts" not in body


def _response(status, body=None, route="bundler"):
    request = httpx.Request("POST", f"https://relay.example/v1/{route}")
    return httpx.Response(status, json=body or {}, request=request)


TOO_OLD = {"error_code": "client_unsupported"}
URL = "https://relay.example"


def test_a_refused_write_raises_it():
    with pytest.raises(relay.RelayClientTooOld, match="too old"):
        relay.raise_for_bundler_status(_response(426, TOO_OLD))


def test_a_426_without_the_code_is_not_too_old():
    with pytest.raises(httpx.HTTPStatusError) as e:
        relay.raise_for_bundler_status(_response(426))
    assert not isinstance(e.value, relay.RelayClientTooOld)


@pytest.mark.parametrize("code", ["payload_too_large", "payload_undecodable"])
def test_a_bad_payload_is_not_too_old_and_was_not_sent(code):
    with pytest.raises(relay.RelayPayloadRefused) as e:
        relay.raise_for_bundler_status(_response(400, {"error_code": code}))
    assert e.value.nothing_sent is True and "not saved" in str(e.value)


def test_after_an_hour_one_caller_asks_and_a_pass_clears(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(relay.time, "monotonic", lambda: now[0])
    relay.note_refused(URL, "bundler")
    with pytest.raises(relay.RelayClientTooOld):
        relay.enter_route(URL, "bundler")
    assert relay.enter_route(URL, "subgraph") is False  # reads are their own route
    now[0] += 3601
    assert relay.enter_route(URL, "bundler") is True
    with pytest.raises(relay.RelayClientTooOld):  # no storm while one asks
        relay.enter_route(URL, "bundler")
    relay.leave_route(URL, "bundler")
    with relay.bundler_route(URL, "pimlico_getUserOperationGasPrice") as note:
        note(_response(200))
    assert relay.enter_route(URL, "bundler") is True  # a gas price clears nothing
    relay.leave_route(URL, "bundler")
    with relay.bundler_route(URL, "eth_sendUserOperation") as note:
        note(_response(200))
    assert relay.enter_route(URL, "bundler") is False


def test_capture_reads_nothing_and_counts_no_try(state, monkeypatch):
    from totalreclaw.agent import lifecycle

    state.add_message("user", "I moved to Porto")
    relay.note_refused(URL, "bundler")
    llm = AsyncMock()
    monkeypatch.setattr(lifecycle, "extract_facts_llm", llm)
    assert lifecycle.auto_extract(state) == []
    assert not llm.called and len(state.get_unprocessed_messages()) == 1
    assert lifecycle.drain_pending_stores(state) == 0


@pytest.mark.parametrize("kind,job,told", [("direct", False, True), ("group", False, False), ("direct", True, False)])
def test_only_a_person_in_a_direct_chat_gets_the_notice(state, monkeypatch, kind, job, told):
    from totalreclaw.hermes import chat_gate, hooks

    monkeypatch.setattr(chat_gate, "decide", lambda **kw: chat_gate.Decision(True, kind, None, job))
    relay.note_refused(URL, "bundler")
    out = hooks.pre_llm_call(state, user_message="hello", platform="cli") or {}
    assert (SENTENCE in out.get("context", "")) is told
    again = hooks.pre_llm_call(state, user_message="hello", platform="cli") or {}
    assert SENTENCE not in again.get("context", "")


def test_a_save_over_the_size_limit_is_not_sent(state, monkeypatch):
    monkeypatch.setattr(userop, "MAX_CALLDATA_BYTES", 10)
    out = asyncio.run(tools.remember({"text": "User prefers PostgreSQL"}, state))
    assert "not saved" in out and "Nothing was sent" in out and SENTENCE not in out


def test_a_queued_fact_that_is_refused_alone_is_set_aside(tmp_path):
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue(tmp_path / "q.sealed", b"k" * 32, "0x" + "ab" * 20)
    queue.add([{"text": "one"}], reason="quota")
    [entry] = queue.take(5)
    queue.set_aside(entry)
    assert queue.take(5) == [] and queue.count() == 0
    assert any(e.get("set_aside") for e in queue._load())  # kept


def test_the_queue_sends_a_bad_payload_once_and_tells(tmp_path):
    from unittest.mock import MagicMock

    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue(tmp_path / "q.sealed", b"k" * 32, "0x" + "ab" * 20)
    queue.add([{"text": "one"}], reason="quota")
    [entry] = queue.take(5)
    client, state = MagicMock(), MagicMock()
    client.remember_batch = AsyncMock(side_effect=relay.RelayPayloadRefused())
    lifecycle._submit_queued(state, client, queue, [entry["fact"]], [entry], [""])
    assert queue.take(5) == [] and client.remember_batch.await_count == 1
    assert "not sent again" in state.push_quota_notice.call_args.args[0]
