"""``TotalReclaw.from_bundle(..., strict=True)``: the client of a server process.

No test uses the network.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import subprocess
import sys
import types
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest

from tests.fakes.fake_erc4337 import VirtualClock, World
from totalreclaw import client as client_mod
from totalreclaw import embedding, relay_login, tuning_loop, userop
from totalreclaw.bundle import derive_bundle_from_mnemonic
from totalreclaw.client import BatchStoreError, BundleDataEdgeUnresolvedError, TotalReclaw
from totalreclaw.relay import reset_refusals

pytestmark = pytest.mark.sign_in

if not relay_login.can_sign():
    if os.environ.get("CI"):
        raise RuntimeError("the core built in CI has no sign-in")
    pytest.skip("the installed core has no sign-in", allow_module_level=True)

# Public BIP-39 test vectors.
PHRASE_A = "abandon " * 11 + "about"
PHRASE_B = "legal winner thank year wave sausage worth useful legal winner thank yellow"
RELAY = "https://relay.example.test"
EDGE = "0x" + "b2" * 20
CHALLENGE = {"nonce": "0x" + "ab" * 32, "domain": "relay.example.test", "chain_id": 100,
             "expiry": 1893456000}
RealAsyncClient = httpx.AsyncClient


class Relay:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str]] = []  # (path, Authorization)
        self.tokens = 0
        self.challenge: tuple[int, dict] = (200, CHALLENGE)
        self.billing_status = 200
        self.billing: object = {"tier": "free", "chain_id": 100, "data_edge_address": EDGE}
        self.reads_refused = False
        self.login_gate: asyncio.Event | None = None

    async def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.requests.append((path, request.headers.get("Authorization", "")))
        if path == "/v1/auth/challenge":
            return httpx.Response(self.challenge[0], json=self.challenge[1])
        if path == "/v1/auth/login":
            if self.login_gate:
                await self.login_gate.wait()
            self.tokens += 1
            return httpx.Response(200, json={
                "access_token": f"tra_stg_{self.tokens}", "expires_in": 86400})
        if path == "/v1/billing/status":
            return httpx.Response(self.billing_status, json=self.billing)
        if self.reads_refused and path == "/v1/subgraph":
            return httpx.Response(403, json={"error_code": "read_quota_exceeded"})
        return httpx.Response(200, json={"data": {"facts": []}, "user_id": "u"})

    def paths(self, path: str) -> list[str]:
        return [auth for p, auth in self.requests if p == path]


@pytest.fixture
def relay(monkeypatch, tmp_path):
    relay = Relay()
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    transport = httpx.MockTransport(relay.handle)

    def http(*a, **kw):
        return RealAsyncClient(transport=transport)

    monkeypatch.setattr(client_mod, "_httpx", types.SimpleNamespace(AsyncClient=http))
    monkeypatch.setattr(relay_login.httpx, "post", lambda url, headers=None, **kw: relay.requests.append(
        (httpx.URL(url).path, headers["Authorization"])) or httpx.Response(200))
    reset_refusals()
    relay_login._open.clear()
    yield relay
    relay_login._open.clear()
    # A write accepted and not seen on chain would hold back the next test's.
    userop._reset_write_state_for_tests()
    userop._reset_sender_locks_for_tests()
    userop._DATA_EDGE_REFRESHERS.clear()


def _bundle(phrase: str = PHRASE_A):
    return derive_bundle_from_mnemonic(phrase, 100, "test", "0x" + "11" * 20)


def _strict(bundle=None, **over) -> TotalReclaw:
    kw = {"server_url": RELAY, "state_dir": None, "chain_id": 100, "data_edge_address": EDGE}
    return TotalReclaw.from_bundle(bundle or _bundle(), strict=True, **{**kw, **over})


def _client(relay: Relay, state_dir: Path, phrase: str = PHRASE_A) -> TotalReclaw:
    client = _strict(_bundle(phrase), state_dir=state_dir)
    transport = httpx.MockTransport(relay.handle)

    async def get_http() -> httpx.AsyncClient:
        return RealAsyncClient(transport=transport)

    client._relay.auth._http = get_http
    client._relay._get_http = get_http  # type: ignore[method-assign]
    return client


def test_the_relay_address_and_the_state_folder_must_be_given(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_SERVER_URL", RELAY)
    for missing in (None, ""):
        with pytest.raises(ValueError, match="server_url"):
            _strict(server_url=missing, state_dir=tmp_path)
    with pytest.raises(ValueError, match="state_dir"):
        _strict()


@pytest.mark.parametrize("name, value", [
    ("data_edge_address", None), ("data_edge_address", ""),
    ("data_edge_address", "0x1234"), ("data_edge_address", "0x" + "zz" * 20),
    ("chain_id", None), ("chain_id", 0), ("chain_id", "100"), ("chain_id", True),
])
def test_the_contract_and_the_chain_must_be_given(tmp_path, name, value):
    with pytest.raises(ValueError, match=name):
        _strict(state_dir=tmp_path, **{name: value})


def test_without_the_switch_the_contract_and_the_chain_are_not_taken():
    for over in ({"chain_id": 100}, {"data_edge_address": EDGE}):
        with pytest.raises(ValueError, match="strict"):
            TotalReclaw.from_bundle(_bundle(), server_url=RELAY, **over)


@pytest.mark.parametrize("billing", [
    {"tier": "free", "chain_id": 100},
    {"tier": "free", "data_edge_address": EDGE},
    {"tier": "pro"},
    [],
    {"chain_id": 100, "data_edge_address": "0x" + "c3" * 20},
    {"chain_id": 84532, "data_edge_address": EDGE},
])
async def test_billing_must_name_the_given_contract_and_chain(relay, monkeypatch, tmp_path, billing):
    world = World()
    VirtualClock(monkeypatch, world)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: None)
    relay.billing = billing
    client = _client(relay, tmp_path)
    for _ in range(2):  # asked again, not remembered as resolved
        with pytest.raises(BundleDataEdgeUnresolvedError):
            await client.remember("I moved to Lisbon", importance=7)
    assert world.executed_payloads == [] and relay.paths("/v1/bundler") == []
    assert (client._chain_id, client._data_edge_address) == (100, EDGE)
    relay.billing = {"tier": "free", "chain_id": 100,
                     "data_edge_address": "0x" + "B2" * 20}  # the same, other letters
    assert await client.resolve_chain_id() == 100
    assert client._data_edge_address == EDGE


FACT_ID = "22222222-2222-4222-8222-222222222222"


@pytest.mark.parametrize("billing", [
    {"chain_id": 100, "data_edge_address": "0x" + "c3" * 20},
    {"chain_id": 84532, "data_edge_address": EDGE},
    {"chain_id": 100.0, "data_edge_address": EDGE},
    {"chain_id": "100", "data_edge_address": EDGE},
    {"data_edge_address": EDGE},
])
async def test_no_write_goes_to_another_contract_and_each_says_that_nothing_was_sent(
    relay, tmp_path, billing
):
    relay.billing = billing
    client = _client(relay, tmp_path)
    for write in (
        lambda: client.remember("I like tea", embedding=[0.1] * 640),
        lambda: client.forget(FACT_ID),
        lambda: client.pin_fact(FACT_ID),
        lambda: client.unpin_fact(FACT_ID),
        lambda: client.retype(FACT_ID, "preference"),
        lambda: client.set_scope(FACT_ID, "work"),
        lambda: client.remember_batch([{"text": "I like tea"}, {"text": "I like rye"}]),
        lambda: client.complete_forget(FACT_ID),
    ):
        with pytest.raises((BundleDataEdgeUnresolvedError, BatchStoreError)) as info:
            await write()
        assert info.value.nothing_sent is True
    assert relay.paths("/v1/bundler") == [] and relay.paths("/v1/subgraph") == []
    await client.close()


async def test_a_refused_write_never_changes_the_contract(relay, tmp_path):
    client = _client(relay, tmp_path)
    relay.billing = {"chain_id": 100, "data_edge_address": "0x" + "c3" * 20}
    assert await client._refresh_data_edge_address(EDGE) is None
    assert client._data_edge_address == EDGE
    assert relay.requests == []


async def test_a_cancelled_close_can_be_repeated(relay, tmp_path):
    client = _client(relay, tmp_path)
    await client._relay.auth.header()
    now = client._relay.auth._clock()
    client._relay.auth._clock = lambda: now + 83_000  # past every random renewal time, not expired
    relay.login_gate = asyncio.Event()
    renewal = asyncio.ensure_future(client._relay.auth.header())
    while len(relay.paths("/v1/auth/login")) < 2:
        await asyncio.sleep(0)
    closing = asyncio.ensure_future(client.close())
    await asyncio.sleep(0.05)
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    relay.login_gate.set()
    with pytest.raises(relay_login.SignInClosed):
        await renewal
    await client.close()
    assert relay_login._open == {}
    assert sorted(relay.paths("/v1/auth/logout")) == ["Bearer tra_stg_1", "Bearer tra_stg_2"]


def test_the_client_name_does_not_come_from_the_environment(monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert _strict(state_dir=tmp_path)._relay.client_id == "python-client"


def test_a_core_without_sign_in_is_refused(monkeypatch, tmp_path):
    monkeypatch.setattr(relay_login, "can_sign", lambda: False)
    with pytest.raises(RuntimeError, match="sign"):
        _strict(state_dir=tmp_path)


@pytest.mark.parametrize("challenge", [
    (404, {}),
    (200, {**CHALLENGE, "domain": "other.example.test"}),
])
async def test_without_sign_in_nothing_is_sent_with_the_recovery_key(relay, tmp_path, challenge):
    relay.challenge = challenge
    client = _client(relay, tmp_path)
    assert client._relay.auth.recovery_key_hex is None
    for _ in range(2):
        with pytest.raises(relay_login.SignInFailed):
            await client._relay.query_subgraph("{ x }", {})
    assert relay.paths("/v1/subgraph") == []
    assert all(auth == "" for _, auth in relay.requests)


async def test_close_signs_out_its_own_token_and_no_other(relay, tmp_path):
    one = _client(relay, tmp_path / "a")
    two = _client(relay, tmp_path / "b", PHRASE_B)
    assert await one._relay.auth.header() == "Bearer tra_stg_1"
    assert await two._relay.auth.header() == "Bearer tra_stg_2"
    await one.close()
    assert relay.paths("/v1/auth/logout") == ["Bearer tra_stg_1"]
    assert list(relay_login._open) == ["tra_stg_2"]
    with pytest.raises(relay_login.SignInClosed):
        await one._relay.auth.header()
    assert relay.paths("/v1/auth/login") == ["", ""]


async def test_a_sign_in_that_ends_after_close_leaves_no_token(relay, tmp_path):
    relay.login_gate = asyncio.Event()
    client = _client(relay, tmp_path)
    call = asyncio.ensure_future(client._relay.auth.header())
    while not relay.paths("/v1/auth/login"):
        await asyncio.sleep(0)
    closing = asyncio.ensure_future(client.close())  # waits for the sign-in
    await asyncio.sleep(0.05)
    assert not closing.done()
    relay.login_gate.set()
    await closing
    with pytest.raises(relay_login.SignInClosed):
        await call
    assert relay_login._open == {}
    assert relay.paths("/v1/auth/logout") == ["Bearer tra_stg_1"]


async def test_close_during_a_renewal_gives_the_old_token_to_nobody(relay, tmp_path):
    client = _client(relay, tmp_path)
    await client._relay.auth.header()
    now = client._relay.auth._clock()
    client._relay.auth._clock = lambda: now + 83_000  # past every random renewal time, not expired
    relay.login_gate = asyncio.Event()
    renewal = asyncio.ensure_future(client._relay.auth.header())
    while len(relay.paths("/v1/auth/login")) < 2:
        await asyncio.sleep(0)
    closing = asyncio.ensure_future(client.close())
    await asyncio.sleep(0.05)
    relay.login_gate.set()
    await closing
    with pytest.raises(relay_login.SignInClosed):
        await renewal
    assert relay_login._open == {}
    assert sorted(relay.paths("/v1/auth/logout")) == ["Bearer tra_stg_1", "Bearer tra_stg_2"]


async def test_a_closed_client_opens_no_connection_and_says_so(relay, tmp_path):
    client = _strict(state_dir=tmp_path)
    await client.close()
    for call in (client.resolve_chain_id, client._relay._get_http, client.status):
        with pytest.raises(relay_login.SignInClosed):
            await call()
    assert len(client._relay._http_per_loop) == 0 and relay.requests == []


async def test_pin_and_forget_use_the_given_folder(relay, monkeypatch, tmp_path):
    seen = []

    async def pin(**kwargs):
        seen.append(kwargs["state_dir"])
        return {}

    monkeypatch.setattr(client_mod, "pin_fact", pin)
    monkeypatch.setattr(client_mod, "unpin_fact", pin)
    client = _client(relay, tmp_path)
    client._ensure_registered = AsyncMock()
    await client.pin_fact("00000000-0000-0000-0000-000000000000")
    await client.unpin_fact("00000000-0000-0000-0000-000000000000")
    assert seen == [tmp_path, tmp_path]


def test_a_cold_model_download_reads_no_variable(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(embedding, "_banner_silenced", False)
    _strict(state_dir=tmp_path)
    embedding._emit_download_banner()
    embedding._emit_download_done()
    assert capsys.readouterr() == ("", "")


def test_in_a_fresh_process_no_totalreclaw_variable_is_read(tmp_path):
    """The other tests run after the imports; a module can read at import, and
    once per process."""
    code = (
        "import os, sys, json\n"
        "os.environ.update({f'TOTALRECLAW_{n}': sys.argv[1] + '/from-env' for n in sys.argv[2:]})\n"
        "read = set()\n"
        "real = type(os.environ).__getitem__\n"
        "def spy(self, key):\n"
        "    if str(key).startswith('TOTALRECLAW_'): read.add(key)\n"
        "    return real(self, key)\n"
        "type(os.environ).__getitem__ = spy\n"
        "from tests.test_strict_client import fresh_process_run\n"
        "fresh_process_run(sys.argv[1])\n"
        "print('READ', json.dumps(sorted(read)))\n"
    )
    env = {k: v for k, v in os.environ.items() if not k.startswith("TOTALRECLAW_")}
    env["HOME"] = str(tmp_path)
    done = subprocess.run(
        [sys.executable, "-c", code, str(tmp_path), *_VARIABLES], env=env, timeout=120,
        cwd=Path(__file__).resolve().parents[1], capture_output=True, text=True,
    )
    assert done.returncode == 0, done.stderr[-3000:]
    assert done.stdout.strip().splitlines()[-1] == "READ []"
    assert not (tmp_path / "from-env").exists()


def fresh_process_run(folder: str) -> None:
    """For the test above: a strict client's whole life, imports included."""
    patch = pytest.MonkeyPatch()
    server = Relay()
    transport = httpx.MockTransport(server.handle)
    patch.setattr(client_mod, "_httpx", types.SimpleNamespace(
        AsyncClient=lambda *a, **kw: RealAsyncClient(transport=transport)))
    patch.setattr(relay_login.httpx, "post", lambda *a, **kw: httpx.Response(200))
    world = World()
    VirtualClock(patch, world)
    patch.setattr("totalreclaw.embedding.model_files_cached", lambda: False)
    client = _client(server, Path(folder) / "state")
    asyncio.run(_whole_life(client, server))


async def _whole_life(client: TotalReclaw, server: Relay) -> None:
    await client.status()
    await client.remember("I moved to Lisbon", importance=7)
    await client.remember_batch([{"text": "I like tea", "importance": 7}])
    await client.recall("tea", query_embedding=[0.1] * 640)
    await client.export_all()
    await client.forget("00000000-0000-0000-0000-000000000000", suppress_reextraction=True)
    await client.complete_forget("00000000-0000-0000-0000-000000000002")
    for change in (client.pin_fact, client.unpin_fact):
        with contextlib.suppress(Exception):  # no such memory
            await change("00000000-0000-0000-0000-000000000003")
    client.forget_ledger.record("00000000-0000-0000-0000-000000000001", "gone", None)
    assert client.pending_store.count() == 0
    server.reads_refused = True
    with contextlib.suppress(Exception):
        await client.recall("tea", query_embedding=[0.1] * 640)
    assert client._relay.read_block is not None, "the read pause was not reached"
    await client.close()


_VARIABLES = (
    "SERVER_URL", "DATA_EDGE_ADDRESS", "SESSION_ID", "TEST", "STATE_DIR", "AGENT_NAME",
    "READ_PAUSE_REPROBE_SECONDS", "TLS_NOTICE", "QUIET_EMBEDDING_BANNER", "CHAIN_ID",
    "EMBEDDING_MODEL",
)


async def test_a_token_that_ran_out_is_not_kept(relay, tmp_path):
    client = _client(relay, tmp_path)
    await client._relay.auth.header()
    now = client._relay.auth._clock()
    client._relay.auth._clock = lambda: now + 90_000
    await client._relay.auth.header()
    assert list(relay_login._open) == ["tra_stg_2"]


async def test_no_totalreclaw_variable_is_read_and_nothing_goes_to_the_home_folder(
    relay, monkeypatch, tmp_path
):
    state = tmp_path / "state"
    for name in ("SERVER_URL", "DATA_EDGE_ADDRESS", "SESSION_ID", "TEST", "STATE_DIR",
                 "AGENT_NAME", "READ_PAUSE_REPROBE_SECONDS", "TLS_NOTICE"):
        monkeypatch.setenv(f"TOTALRECLAW_{name}", str(tmp_path / "from-env"))
    read: set[str] = set()
    environ = type(os.environ)
    real = environ.__getitem__

    def spy(self, key):
        if str(key).startswith("TOTALRECLAW_"):
            read.add(key)
        return real(self, key)

    monkeypatch.setattr(environ, "__getitem__", spy)
    world = World()
    VirtualClock(monkeypatch, world)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: None)

    client = _client(relay, state)
    await client.resolve_address()
    await client.status()
    await client.remember("I moved to Lisbon", importance=7)
    await client.remember_batch([{"text": "I like tea", "importance": 7}])
    await client.recall("tea", query_embedding=[0.1] * 640)
    await client.export_all()
    with contextlib.suppress(Exception):
        await client.forget("00000000-0000-0000-0000-000000000000")
    client.forget_ledger.record("00000000-0000-0000-0000-000000000001", "gone", None)
    await client.close()

    assert read == set()
    assert client._data_edge_address == EDGE
    assert client.forget_ledger.path.parent == state and client.forget_ledger.path.exists()
    assert client.pending_store.count() == 0
    assert list(Path(os.environ["HOME"]).rglob("*")) == []
    assert not (tmp_path / "from-env").exists()
    sent = [auth for path, auth in relay.requests if not path.startswith("/v1/auth/")]
    assert sent and all(auth.startswith("Bearer tra_stg_") for auth in sent)
    assert len(world.executed_payloads) >= 1


async def test_a_failed_billing_read_ignores_the_contract_variable(relay, monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_DATA_EDGE_ADDRESS", EDGE)
    relay.billing_status = 500
    client = _client(relay, tmp_path)
    with pytest.raises(BundleDataEdgeUnresolvedError) as raised:
        await client.resolve_chain_id()
    assert "TOTALRECLAW_" not in str(raised.value)


def test_the_decision_and_feedback_logs_are_in_the_given_folder(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / "from-env"))
    assert tuning_loop.decisions_log_path(tmp_path) == tmp_path / "decisions.jsonl"
    assert tuning_loop.feedback_log_path(tmp_path) == tmp_path / "feedback.jsonl"
    log = tmp_path / "decisions.jsonl"
    log.write_text("not json\n", encoding="utf-8")
    tuning_loop.remove_decision_rows(["x"], state_dir=tmp_path)
    assert log.read_text(encoding="utf-8") == ""
