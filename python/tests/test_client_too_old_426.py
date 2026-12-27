"""HTTP 426: the relay no longer accepts this version (internal#573). Every
path says so; none shows an empty vault."""
from __future__ import annotations

import asyncio
import json
import time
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
    suspects: list = []
    lifecycle._submit_queued(state, client, queue, [entry["fact"]], [entry], [""], suspects)
    lifecycle._judge_refused(state, queue, suspects, True)  # another write passed
    assert queue.take(5) == [] and client.remember_batch.await_count == 1
    assert "not sent again" in state.push_quota_notice.call_args.args[0]


# -- through the real write path (internal#573 audit) -------------------------

WRITE_METHODS = ("pm_sponsorUserOperation", "eth_sendUserOperation")


def _client_with(monkeypatch, tmp_path, answer):
    """A real client; *answer* returns a response for a write, reads are empty."""
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content or b"{}")
        if request.url.path == "/v1/subgraph":
            return httpx.Response(200, json={"data": {"facts": []}})
        method = body.get("method")
        if method == "pimlico_getUserOperationGasPrice":
            price = {"maxFeePerGas": "0x1", "maxPriorityFeePerGas": "0x1"}
            return httpx.Response(200, json={"result": {"fast": price}})
        if method in WRITE_METHODS:
            return answer(method)
        return httpx.Response(200, json={"result": None})

    real = httpx.AsyncClient

    def mocked(*a, **kw):
        kw["transport"] = httpx.MockTransport(handler)
        kw.pop("http2", None)
        return real(*a, **kw)

    monkeypatch.setattr(httpx, "AsyncClient", mocked)
    for name, value in (("get_nonce", 5), ("_eth_get_code", "0x01"), ("_eth_block_number", 1000)):
        monkeypatch.setattr(userop, name, AsyncMock(return_value=value))
    client = TotalReclaw(
        recovery_phrase=MNEMONIC,
        server_url=URL,
        wallet_address="0x2c0cf74b2b76110708ca431796367779e3738250",
    )
    client._registered = True
    client._chain_id_resolved = True
    return client


def _queue(tmp_path, *texts):
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue(tmp_path / "q.sealed", b"k" * 32, "0x" + "ab" * 20)
    queue.add([{"text": t} for t in texts], reason="not_sent")
    return queue


def _send_queued(client, queue):
    from unittest.mock import MagicMock

    from totalreclaw.agent import lifecycle

    state = MagicMock()
    entries = queue.take(10)
    suspects: list = []
    out = lifecycle._submit_queued(
        state, client, queue, [dict(e["fact"]) for e in entries], entries, [""] * len(entries),
        suspects,
    )
    lifecycle._judge_refused(state, queue, suspects, out[0] > 0)
    return out, state


def test_refused_writes_count_no_try_and_no_refusal(monkeypatch, tmp_path):
    client = _client_with(monkeypatch, tmp_path, lambda m: httpx.Response(426, json=TOO_OLD))
    queue = _queue(tmp_path, "one", "two", "three")
    now = [1_000_000.0]
    monkeypatch.setattr(relay.time, "monotonic", lambda: now[0])
    for _ in range(8):  # a day apart: more than the tries a fact has
        (stored, stop), state = _send_queued(client, queue)
        assert stored == 0 and stop is True
        assert not state.push_quota_notice.called
        now[0] += 86400
    entries = queue._load()
    assert [e["fact"]["text"] for e in entries] == ["one", "two", "three"]
    assert all(e["attempts"] == 0 and "refusals" not in e for e in entries)


def _drain(client, queue, state, **kw):
    from totalreclaw.agent import lifecycle

    with patch.object(lifecycle, "_pending_store", lambda c: queue):
        return lifecycle.drain_pending_stores(state, client, max_facts=10, **kw)


def _clock(monkeypatch):
    now = [time.time()]
    monkeypatch.setattr(time, "time", lambda: now[0])
    return now


def _alone(queue):
    """Mark every queued entry to be sent by itself."""
    entries = queue.take(20)
    for e in entries:
        e["refusals"] = 2
    queue.put_back(entries)


def test_a_relay_that_refuses_every_write_sets_nothing_aside(monkeypatch, tmp_path):
    from unittest.mock import MagicMock

    asked = []

    def bad(method):
        asked.append(method)
        return httpx.Response(400, json={"error_code": "payload_undecodable"})

    client = _client_with(monkeypatch, tmp_path, bad)
    now = _clock(monkeypatch)
    texts = ["User likes tea", "User lives in Porto", "User owns a cat",
             "User runs on Sundays", "User speaks Dutch"]
    queue = _queue(tmp_path, *texts)
    _alone(queue)
    state = MagicMock()
    for hour in range(12):
        for _ in range(4):  # several turns within the hour
            before = len(asked)
            _drain(client, queue, state)
            assert len(asked) - before <= 2
        now[0] += 3601
    entries = queue._load()
    assert sorted(e["fact"]["text"] for e in entries) == sorted(texts)
    assert all(e["attempts"] == 0 and not e.get("set_aside") for e in entries)
    assert not state.push_quota_notice.called and asked


def test_two_bad_facts_in_a_row_are_set_aside_once_a_write_passes(monkeypatch, tmp_path):
    from unittest.mock import MagicMock

    sent: list = []

    async def batch(facts, source=""):
        texts = [f["text"] for f in facts]
        sent.append(texts)
        if any("BAD" in t for t in texts):
            raise relay.RelayPayloadRefused()
        return [f"id-{t}" for t in texts]

    client = MagicMock(settle_pending_writes=None, fetch_recent_facts=None)
    client.remember_batch = batch
    now = _clock(monkeypatch)
    queue = _queue(tmp_path, "BAD likes tea", "BAD lives in Porto",
                   "User owns a grey cat", "User runs on Sundays")
    _alone(queue)
    state = MagicMock()
    assert _drain(client, queue, state) == 0 and len(sent) == 2  # both refused: stop
    assert not state.push_quota_notice.called
    assert _drain(client, queue, state) == 2  # the good ones are not held back
    now[0] += 3601
    queue.add([{"text": "User speaks Dutch"}], reason="not_sent")
    assert _drain(client, queue, state) == 1  # a good one passes, so the two are bad
    entries = queue._load()
    assert len(entries) == 2 and all(e.get("set_aside") for e in entries)
    assert state.push_quota_notice.call_count == 2


def test_a_relay_that_starts_to_refuse_after_a_write_sets_two_aside_at_most(monkeypatch, tmp_path):
    from unittest.mock import MagicMock

    client = _client_with(
        monkeypatch, tmp_path,
        lambda m: httpx.Response(400, json={"error_code": "payload_too_large"}),
    )
    queue = _queue(tmp_path, "User likes tea", "User lives in Porto", "User owns a cat",
                   "User runs on Sundays", "User speaks Dutch")
    _alone(queue)
    _drain(client, queue, MagicMock(), write_passed=True)
    assert [bool(e.get("set_aside")) for e in queue._load()].count(True) == 2
    assert len(queue.take(10)) == 3


def test_unreadable_facts_do_not_keep_the_good_ones_waiting(monkeypatch, tmp_path):
    """One session a day, nothing new saved."""
    from unittest.mock import MagicMock

    async def batch(facts, source=""):
        if any("BAD" in f["text"] for f in facts):
            raise relay.RelayPayloadRefused()
        return [f"id-{f['text']}" for f in facts]

    client = MagicMock(settle_pending_writes=None, fetch_recent_facts=None)
    client.remember_batch = batch
    now = _clock(monkeypatch)
    queue = _queue(tmp_path, "BAD likes tea", "BAD lives in Porto",
                   "User owns a grey cat", "User runs on Sundays")
    _alone(queue)
    stored = 0
    for _ in range(3):
        stored += _drain(client, queue, MagicMock())
        now[0] += 86400
    assert stored == 2
    assert all(e.get("set_aside") for e in queue._load())


def test_a_held_fact_is_judged_after_the_next_write_that_passes(monkeypatch, tmp_path):
    """Short sessions: the session-start drain refuses and holds it first."""
    from unittest.mock import MagicMock

    client = _client_with(
        monkeypatch, tmp_path,
        lambda m: httpx.Response(400, json={"error_code": "payload_too_large"}),
    )
    queue = _queue(tmp_path, "User likes tea")
    state = MagicMock()
    _drain(client, queue, state)  # session start: held
    assert not queue._load()[0].get("set_aside")
    _drain(client, queue, state, write_passed=True)  # a write of the session passed
    assert queue._load()[0].get("set_aside") and state.push_quota_notice.call_count == 1


def test_a_bad_fact_is_set_aside_when_a_write_just_passed(monkeypatch, tmp_path):
    from unittest.mock import MagicMock

    client = _client_with(
        monkeypatch, tmp_path,
        lambda m: httpx.Response(400, json={"error_code": "payload_undecodable"}),
    )
    queue = _queue(tmp_path, "one")
    state = MagicMock()
    _drain(client, queue, state, write_passed=True)
    assert "not sent again" in state.push_quota_notice.call_args.args[0]
    assert queue.take(5) == [] and len(queue._load()) == 1


def test_a_bad_payload_in_a_group_is_then_sent_alone(monkeypatch, tmp_path):
    client = _client_with(
        monkeypatch, tmp_path,
        lambda m: httpx.Response(400, json={"error_code": "payload_undecodable"}),
    )
    queue = _queue(tmp_path, "one", "two")
    _, state = _send_queued(client, queue)
    assert not state.push_quota_notice.called
    assert [e["refusals"] for e in queue._load()] == [2, 2]  # sent alone from here
    assert all(e["attempts"] == 0 for e in queue._load())


@pytest.mark.parametrize("code,said", [(426, "too old"), (400, "could not read it")])
def test_forget_says_why_only_writes_were_refused(monkeypatch, tmp_path, code, said):
    from totalreclaw import forget_op

    body = TOO_OLD if code == 426 else {"error_code": "payload_undecodable"}
    client = _client_with(monkeypatch, tmp_path, lambda m: httpx.Response(code, json=body))
    why: list = []
    failure = asyncio.run(client._ensure_address()) or asyncio.run(
        forget_op._send(client, [b"\x0a\x01x"], why)
    )
    assert failure in ("write_failed", "write_unknown")
    assert said in why[0]


@pytest.mark.parametrize("payload,reason", [(False, "client_too_old"), (True, "refused")])
def test_a_refused_session_summary_is_queued(state, monkeypatch, payload, reason):
    if payload:  # a relay that reads no payload: the summary waits too
        monkeypatch.setattr(
            state.get_client(), "remember", AsyncMock(side_effect=relay.RelayPayloadRefused())
        )
    from totalreclaw.agent import lifecycle
    from totalreclaw.agent.debrief import Crystal

    crystal = Crystal(narrative="The user planned a trip to Porto.", importance=8)
    monkeypatch.setattr(lifecycle, "generate_crystal", AsyncMock(return_value=crystal))
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, *a, **kw: c)
    for i in range(6):
        state.add_message("user", f"I plan trip {i} to Porto")
    outcome: list = []
    lifecycle.session_debrief(state, gate_already_passed=True, outcome=outcome)
    assert outcome == ["queued"]
    queue = state.get_client().pending_store
    assert [e["reason"] for e in queue._load()] == [reason]


def test_a_full_queue_says_what_was_dropped(tmp_path, monkeypatch):
    from totalreclaw.agent.pending_store import PendingStoreQueue

    monkeypatch.setattr(PendingStoreQueue, "MAX_ENTRIES", 2)
    queue = _queue(tmp_path, "one", "two", "three")
    assert "1 oldest were dropped" in queue.take_overflow_notice()
    assert queue.take_overflow_notice() is None


def test_a_sub_agent_does_not_use_up_the_notice(state, monkeypatch):
    from totalreclaw.hermes import chat_gate, hooks

    monkeypatch.setattr(
        chat_gate, "decide", lambda **kw: chat_gate.Decision(True, "direct", None, False)
    )
    monkeypatch.setattr(chat_gate, "_is_sub_agent", lambda: True)
    relay.note_refused(URL, "bundler")
    out = hooks.pre_llm_call(state, user_message="hello", platform="cli") or {}
    assert SENTENCE not in out.get("context", "")
    monkeypatch.setattr(chat_gate, "_is_sub_agent", lambda: False)
    out = hooks.pre_llm_call(state, user_message="hello", platform="cli") or {}
    assert SENTENCE in out.get("context", "")


def test_an_import_stops_at_the_first_refusal(monkeypatch, tmp_path):
    from totalreclaw.imports import engine as eng
    from totalreclaw.imports.adapters.types import ConversationChunk

    client = _client_with(monkeypatch, tmp_path, lambda m: httpx.Response(426, json=TOO_OLD))
    calls = []

    async def extract(messages, timestamp, **kw):
        calls.append(1)
        return [{"text": f"User plans trip {len(calls)}", "type": "claim", "importance": 8}]

    chunks = [
        ConversationChunk(
            title=f"c{i}", messages=[{"role": "user", "text": f"I plan trip {i}"}],
            timestamp=None,
        )
        for i in range(4)
    ]
    parsed = eng.AdapterParseResult(facts=[], chunks=chunks, total_messages=4, warnings=[], errors=[])
    monkeypatch.setattr(eng, "get_adapter", lambda s: type("A", (), {"parse": lambda *a, **k: parsed})())
    engine = eng.ImportEngine(client, llm_extract=extract)
    first = asyncio.run(engine.process_batch("chatgpt", content="x", batch_size=2))
    assert first.client_too_old and first.facts_stored == 0
    asked = len(calls)
    second = asyncio.run(engine.process_batch("chatgpt", content="x", offset=2, batch_size=2))
    assert second.client_too_old and len(calls) == asked
    assert any(SENTENCE in e for e in second.errors)


def test_a_batch_queued_again_keeps_its_session_and_time(state, monkeypatch):
    from totalreclaw.agent import lifecycle

    kept = {}
    monkeypatch.setattr(lifecycle, "enqueue_messages", lambda *a, **kw: kept.update(kw) or "disk")
    state.add_message("user", "I moved to Porto")
    relay.note_refused(URL, "bundler")
    lifecycle.auto_extract(
        state, on_paused=lifecycle.ON_PAUSED_QUEUE,
        session_id_override="chat-a", source_at="2026-12-20T10:00:00Z",
    )
    assert (kept["session_id"], kept["source_at"]) == ("chat-a", "2026-12-20T10:00:00Z")
