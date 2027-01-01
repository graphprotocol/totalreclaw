"""``TotalReclaw.from_bundle(..., strict=True)``: the client of a server process.

No test uses the network.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import types
from pathlib import Path

import httpx
import pytest

from tests.fakes.fake_erc4337 import VirtualClock, World
from totalreclaw import client as client_mod
from totalreclaw import relay_login, tuning_loop, userop
from totalreclaw.bundle import derive_bundle_from_mnemonic
from totalreclaw.client import BundleDataEdgeUnresolvedError, TotalReclaw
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
            return httpx.Response(self.billing_status, json={
                "tier": "free", "chain_id": 100, "data_edge_address": EDGE})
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


def _client(relay: Relay, state_dir: Path, phrase: str = PHRASE_A) -> TotalReclaw:
    client = TotalReclaw.from_bundle(
        _bundle(phrase), server_url=RELAY, strict=True, state_dir=state_dir)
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
            TotalReclaw.from_bundle(_bundle(), server_url=missing, strict=True, state_dir=tmp_path)
    with pytest.raises(ValueError, match="state_dir"):
        TotalReclaw.from_bundle(_bundle(), server_url=RELAY, strict=True)


def test_a_core_without_sign_in_is_refused(monkeypatch, tmp_path):
    monkeypatch.setattr(relay_login, "can_sign", lambda: False)
    with pytest.raises(RuntimeError, match="sign"):
        TotalReclaw.from_bundle(_bundle(), server_url=RELAY, strict=True, state_dir=tmp_path)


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
    await client.close()
    relay.login_gate.set()
    with pytest.raises(relay_login.SignInClosed):
        await call
    assert relay_login._open == {}
    assert relay.paths("/v1/auth/logout") == ["Bearer tra_stg_1"]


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
    assert sent and all(auth == "" or auth.startswith("Bearer tra_stg_") for auth in sent)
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
