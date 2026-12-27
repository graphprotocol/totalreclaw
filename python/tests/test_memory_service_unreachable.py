"""A memory service that is down or silent: tool calls answer in time and say so.

The fake relay listens on 127.0.0.1; the request limit is shortened.
"""
from __future__ import annotations

import base64
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from totalreclaw import confirm_indexed, operations, unreachable, userop
from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
from totalreclaw.agent import loop_runner, recall as recall_mod
from totalreclaw.hermes import chat_gate, memory_provider, tools
from totalreclaw.hermes import hooks
from totalreclaw.hermes.state import PluginState

SENTENCE = unreachable.SENTENCE
FACT = "11111111-2222-3333-4444-555555555555"
LIMIT = 0.3


class Relay:
    """``silent`` names the path parts that are accepted and never answered."""

    def __init__(self):
        self.silent: tuple = ()
        self.errors = False  # every answer is 200 with ``errors``
        self.search_errors = False
        self.asked: list = []
        relay = self
        self.release = threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                self.answer(b"")

            def do_POST(self):
                self.answer(self.rfile.read(int(self.headers.get("Content-Length", 0))))

            def answer(self, raw):
                body = json.loads(raw) if raw else {}
                relay.asked.append(f"{self.path.split('?')[0]} {body.get('method', '')}".strip())
                if any(part in self.path for part in relay.silent):
                    relay.release.wait(10)
                    return
                down = relay.errors or (relay.search_errors and "/v1/subgraph" in self.path)
                if down:
                    out = {"errors": [{"message": "indexer down"}]}
                elif "/v1/register" in self.path:
                    out = {"user_id": "u"}
                elif "/v1/billing" in self.path:
                    out = {"tier": "free", "chain_id": 100, "data_edge_address": "0x" + "11" * 20,
                           "free_writes_used": 0, "free_writes_limit": 250}
                elif "/v1/bundler" in self.path:
                    out = {"jsonrpc": "2.0", "id": 1, "error": {"code": -1, "message": "bundler reached"}}
                else:
                    keys = body.get("variables", {})
                    grouped = {f"c{i}": [] for i in range(len(keys)) if f"t{i}" in keys}
                    out = {"data": grouped or {"blindIndexes": [], "facts": []}}
                data = json.dumps(out).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.release.set()
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def relay():
    r = Relay()
    yield r
    r.close()


@pytest.fixture
def make_state(monkeypatch):
    monkeypatch.setattr(unreachable, "REQUEST_TIMEOUT_S", LIMIT)
    monkeypatch.setattr(recall_mod, "_embed_query_or_none", lambda q: None)

    async def chain(*a, **k):
        return "0x" + "0" * 63 + "1"

    monkeypatch.setattr(userop, "_eth_call", chain)
    monkeypatch.setattr(userop, "_eth_get_code", chain)

    def make(url):
        from mnemonic import Mnemonic

        for name in ("SERVER", "RELAY", "SUBGRAPH", "RPC", "SA_RPC"):
            monkeypatch.setenv(f"TOTALRECLAW_{name}_URL", url)
        state = PluginState()
        state.configure(Mnemonic("english").generate(128))
        return state

    return make


def call(fn, args, state):
    """The route both Hermes tool paths take, in a direct chat."""
    chat = chat_gate.Decision(True, chat_gate.DIRECT)
    run = chat_gate.as_asker(chat, lambda a, **k: fn(a, state), args, {})
    started = time.monotonic()
    out = json.loads(loop_runner.run_sync(run()))
    return out, time.monotonic() - started


CALLS = {
    "recall": (tools.recall, {"query": "what is my favourite colour"}),
    "remember": (tools.remember, {"text": "Ann likes green tea"}),
    "pin": (tools.pin, {"fact_id": FACT}),
    "status": (tools.status, {}),
    "export": (tools.export_all, {}),
}


@pytest.mark.parametrize("name", CALLS)
def test_a_silent_relay_is_waited_for_at_most_twice(relay, make_state, name):
    relay.silent = ("/",)
    out, _ = call(*CALLS[name], make_state(relay.url))
    assert out["error"] == SENTENCE and out["cause"]
    assert len(relay.asked) <= 3, relay.asked  # billing, then one silent request


def test_silent_relay_forget_answers_and_removes_nothing(relay, make_state):
    relay.silent = ("/",)
    out, took = call(tools.forget, {"fact_id": FACT}, make_state(relay.url))
    assert out["deleted"] is False and out["reason"] == "reads_unavailable"
    assert took < 4 * LIMIT + 1


@pytest.mark.parametrize("name", CALLS)
def test_a_closed_port_says_so(make_state, name):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    out, _ = call(*CALLS[name], make_state(f"http://127.0.0.1:{port}"))
    assert out["error"] == SENTENCE and out["cause"]


@pytest.mark.parametrize("query", ["what is my favourite colour", "tea"])
def test_200_with_errors_is_not_an_empty_vault(relay, make_state, query):
    relay.errors = True
    state = make_state(relay.url)
    out, _ = call(tools.recall, {"query": query}, state)
    assert out["error"] == SENTENCE and "memories" not in out
    assert recall_mod.auto_recall(query, state) == SENTENCE


def test_an_empty_vault_stays_empty(relay, make_state):
    state = make_state(relay.url)
    out, _ = call(tools.recall, {"query": "what is my favourite colour"}, state)
    assert out["count"] == 0 and out["memories"] == []
    assert recall_mod.auto_recall("what is my favourite colour", state) is None


def test_a_silent_search_alone_does_not_stop_a_save(relay, make_state):
    relay.silent = ("/v1/subgraph",)
    state = make_state(relay.url)
    call(tools.remember, {"text": "Ann likes green tea"}, state)
    assert any(a.startswith("/v1/bundler") for a in relay.asked), relay.asked


def test_automatic_recall_gives_up_before_hermes_does(relay, make_state, monkeypatch):
    relay.silent = ("/",)
    monkeypatch.setattr(unreachable, "REQUEST_TIMEOUT_S", 5.0)
    started = time.monotonic()
    out = recall_mod.auto_recall("tea", make_state(relay.url), deadline_s=0.3)
    assert out == SENTENCE and time.monotonic() - started < 2
    assert memory_provider.PREFETCH_DEADLINE_S < 8


@pytest.mark.parametrize("kind,shown", [(chat_gate.DIRECT, True), (chat_gate.GROUP, False)])
def test_only_a_direct_chat_is_told(monkeypatch, kind, shown):
    monkeypatch.setattr(hooks, "auto_recall", lambda *a, **k: SENTENCE)
    monkeypatch.setattr(chat_gate, "decide", lambda *a, **k: chat_gate.Decision(True, kind))
    from unittest.mock import MagicMock

    state = MagicMock()
    state.is_configured.return_value = True
    provider = memory_provider.TotalReclawMemoryProvider.__new__(memory_provider.TotalReclawMemoryProvider)
    provider._state, provider._chat = state, None
    monkeypatch.setattr(provider, "_memory_allowed", lambda: True, raising=False)
    assert provider.prefetch("tea") == (SENTENCE if shown else "")

    state._provider_active = False
    state.get_quota_warning.return_value = None
    state.pending_read_block_notice.return_value = None
    state.turn_count = 0
    out = hooks.pre_llm_call(state, is_first_turn=True, user_message="tea", conversation_history=[])
    assert (SENTENCE in json.dumps(out)) is shown


def test_status_on_200_with_errors_says_so(relay, make_state):
    relay.errors = True
    out, _ = call(tools.status, {}, make_state(relay.url))
    assert out["error"] == SENTENCE and out["cause"]


@pytest.mark.parametrize("down", [True, False])
def test_a_save_says_when_it_was_not_checked_for_duplicates(relay, make_state, monkeypatch, down):
    from totalreclaw.client import TotalReclaw

    async def stored(self, text, **kwargs):
        return FACT

    monkeypatch.setattr(TotalReclaw, "remember", stored)
    relay.search_errors = down
    out, _ = call(tools.remember, {"text": "Ann likes green tea"}, make_state(relay.url))
    assert out["stored"] is True
    assert out.get("duplicate_check") == ("not_done" if down else None)
    assert ("not checked for duplicates" in out.get("note", "")) is down


def test_a_save_on_200_with_errors_says_so(relay, make_state):
    relay.errors = True
    out, _ = call(tools.remember, {"text": "Ann likes green tea"}, make_state(relay.url))
    assert out["error"] == SENTENCE and "no result or error" in out["cause"]


def test_a_send_that_was_not_made_is_known(relay):
    with unreachable.one_call():
        unreachable._CALL.get().add("relay")
        with pytest.raises(unreachable.MemoryServiceSilent) as raised:
            loop_runner.run_sync(userop._submit_userop())
    assert raised.value.nothing_sent is True


def test_the_prefetch_deadline_includes_the_query_embedding(relay, make_state, monkeypatch):
    relay.silent = ("/",)
    state = make_state(relay.url)
    monkeypatch.setattr(unreachable, "REQUEST_TIMEOUT_S", 5.0)
    monkeypatch.setattr(recall_mod, "_embed_query_or_none", lambda q: time.sleep(0.8))
    started = time.monotonic()
    out = recall_mod.auto_recall("tea", state, deadline_s=1.0)
    assert out == SENTENCE and time.monotonic() - started < 1.5


@pytest.mark.parametrize("name,args", [("upgrade", {}), ("top_up", {"pack": "1000"})])
def test_a_checkout_request_is_bounded_too(relay, make_state, name, args):
    relay.silent = ("/v1/billing/checkout", "/v1/billing/topup")
    _, took = call(getattr(tools, name), args, make_state(relay.url))
    assert took < 4 * LIMIT + 1


class _PartlySilent:
    """A search fake: the hit is only in the id lookup, and one later chunk
    request gets no answer."""

    def __init__(self, keys, silent):
        self.keys, self.silent, self.chunks = keys, silent, 0

    async def query_subgraph(self, query, variables):
        async def answer(**kwargs):
            if "trapdoors" in variables:
                self.chunks += 1
                if self.silent and self.chunks == 2:
                    raise httpx.ReadTimeout("")
                return {"data": {"blindIndexes": [{"id": "i", "fact": {"id": "old"}}]}}
            if "ids" in variables:
                blob = "0x" + base64.b64decode(encrypt("an older memory", self.keys.encryption_key)).hex()
                return {"data": {"facts": [{"id": "old", "encryptedBlob": blob, "isActive": True}]}}
            return {"data": {"facts": []}}

        return await unreachable.ask(answer, "search")


@pytest.mark.parametrize("silent", [True, False])
def test_a_hit_is_still_fetched_and_the_loss_is_noted(monkeypatch, silent):
    monkeypatch.setattr(operations, "SEARCH_SUBQUERIES_PER_REQUEST", 1)
    keys = derive_keys_from_mnemonic("abandon " * 11 + "about")
    relay = _PartlySilent(keys, silent)

    async def search():
        with unreachable.one_call(), unreachable.watch_search() as lost:
            found = await operations.search_facts(
                "where did we keep the older memory about the garden shed, the green ladder, spare keys and winter tyres", keys, "0x" + "ab" * 20, relay,
            )
        return found, bool(lost)

    found, lost = loop_runner.run_sync(search())
    assert [r.text for r in found] == ["an older memory"] and lost is silent


def test_recall_and_remember_say_that_a_part_was_lost(relay, make_state, monkeypatch):
    from totalreclaw.client import TotalReclaw

    async def partial(self, query, **kwargs):
        unreachable.note_lost()
        return []

    async def stored(self, text, **kwargs):
        return FACT

    monkeypatch.setattr(TotalReclaw, "recall", partial)
    monkeypatch.setattr(TotalReclaw, "remember", stored)
    state = make_state(relay.url)
    out, _ = call(tools.recall, {"query": "tea"}, state)
    assert out["incomplete"] is True
    out, _ = call(tools.remember, {"text": "Ann likes green tea"}, state)
    assert out["stored"] is True and out["duplicate_check"] == "not_done"
    assert recall_mod.auto_recall("tea", state) == SENTENCE


def test_confirm_does_not_wait_for_polls_that_are_not_sent():
    class Silent:
        async def query_subgraph(self, query, variables):
            raise unreachable.MemoryServiceSilent("no answer")

    started = time.monotonic()
    ok = loop_runner.run_sync(confirm_indexed.confirm_indexed(FACT, Silent(), owner="0x" + "ab" * 20))
    assert ok is False and time.monotonic() - started < 2
