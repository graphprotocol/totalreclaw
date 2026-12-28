"""Sign-in in the Python client: what the shared table does not cover."""
from __future__ import annotations

import asyncio
import json
import logging
import threading

import httpx
import pytest

from totalreclaw import relay_login, unreachable
from totalreclaw.relay import RelayClient, reset_refusals
from totalreclaw.userop import NothingSentError

pytestmark = pytest.mark.sign_in

if not relay_login.can_sign():  # CI builds the core of this branch
    pytest.skip("the installed core has no sign-in", allow_module_level=True)

RELAY = "https://relay.example.test"
KEY = "11" * 32
ACCOUNT = "0x" + "11" * 20
CHALLENGE = {"nonce": "0x" + "ab" * 32, "domain": "relay.example.test", "chain_id": 100,
             "expiry": 1893456000}


@pytest.fixture(autouse=True)
def _clean():
    reset_refusals()
    relay_login._open.clear()
    yield
    relay_login._open.clear()


class Relay:
    def __init__(self) -> None:
        self.paths: list[str] = []
        self.tokens = 0
        self.challenge_status = 200
        self.call_status: list[int] = []
        self.silent_challenge = False

    async def handle(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.paths.append(path)
        await asyncio.sleep(0.01)
        if path == "/v1/auth/challenge":
            if self.silent_challenge:
                raise httpx.ReadTimeout("silent", request=request)
            return httpx.Response(self.challenge_status, json=CHALLENGE)
        if path == "/v1/auth/login":
            self.tokens += 1
            return httpx.Response(200, json={
                "access_token": f"tra_stg_{self.tokens}", "expires_in": 86400})
        status = self.call_status.pop(0) if self.call_status else 200
        return httpx.Response(status, json={"data": {}, "user_id": "u"} if status == 200
                              else {"error_code": "token_expired"})


def _client(relay: Relay, key: bytes = b"\x22" * 32) -> RelayClient:
    client = RelayClient(relay_url=RELAY, auth_key_hex=KEY, wallet_address=ACCOUNT, signing_key=key)
    transport = httpx.MockTransport(relay.handle)

    async def get_http() -> httpx.AsyncClient:  # one per event loop, as in use
        return httpx.AsyncClient(transport=transport)

    client.auth._http = get_http
    client._get_http = get_http  # type: ignore[method-assign]
    return client


def test_two_loops_in_two_threads_and_twenty_calls_sign_in_once():
    relay = Relay()
    client = _client(relay)
    start = threading.Barrier(2)
    failed: list = []

    async def ten() -> None:
        await asyncio.gather(*[client.query_subgraph("{ x }", {}) for _ in range(10)])

    def run() -> None:
        start.wait()
        try:
            asyncio.run(ten())
        except BaseException as exc:  # noqa: BLE001
            failed.append(exc)

    threads = [threading.Thread(target=run) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert not failed
    assert relay.paths.count("/v1/auth/login") == 1
    assert relay.paths.count("/v1/subgraph") == 20


async def test_a_sign_in_whose_caller_is_cancelled_is_taken_over():
    relay = Relay()
    client = _client(relay)
    first = asyncio.ensure_future(client.auth.header())
    second = asyncio.ensure_future(client.auth.header())
    await asyncio.sleep(0.005)
    first.cancel()
    assert await second == "Bearer tra_stg_1"


async def test_each_account_has_its_own_session():
    relay = Relay()
    one, two = _client(relay, b"\x22" * 32), _client(relay, b"\x33" * 32)
    assert await one.auth.header() != await two.auth.header()


async def test_an_older_core_uses_the_recovery_key(monkeypatch):
    monkeypatch.setattr(relay_login, "can_sign", lambda: False)
    relay = Relay()
    client = _client(relay)
    await client.query_subgraph("{ x }", {})
    assert await client.auth.header() == f"Bearer {KEY}"
    assert relay.paths == ["/v1/subgraph"]


async def test_no_answer_to_the_sign_in_is_unreachable_and_the_call_reads_no_more():
    relay = Relay()
    relay.silent_challenge = True
    client = _client(relay)
    with unreachable.one_call():
        with pytest.raises(httpx.TransportError) as first:
            await client.query_subgraph("{ x }", {})
        assert unreachable.is_unreachable(first.value)
        with pytest.raises(httpx.TransportError):
            await client.get_billing_status()
    assert relay.paths == ["/v1/auth/challenge"]


async def test_neither_the_token_nor_the_key_is_logged_or_written(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("HOME", str(tmp_path))
    caplog.set_level(logging.DEBUG)
    relay = Relay()
    relay.call_status = [401, 401]
    client = _client(relay)
    with pytest.raises(Exception) as refused:
        await client.query_subgraph("{ x }", {})
    logged = caplog.text + str(refused.value) + repr(client.auth)
    written = "".join(p.read_text(errors="ignore") for p in tmp_path.rglob("*") if p.is_file())
    for secret in ("tra_stg_", KEY, "22" * 32):
        assert secret not in logged + written


def _write(relay: Relay, client: RelayClient):
    from totalreclaw.userop import _relay_rpc, _RelayHeaders

    async def run():
        http = await client._get_http()
        return await _relay_rpc(http, RELAY, _RelayHeaders(client.auth, {}),
                                "eth_sendUserOperation", [])

    return run()


async def test_a_send_turned_away_whose_new_sign_in_fails_says_nothing_was_sent():
    relay = Relay()
    client = _client(relay)
    await client.auth.header()
    relay.call_status = [401]
    relay.challenge_status = 500
    with pytest.raises(Exception) as failed:
        await _write(relay, client)
    assert failed.value.refused_before_send is True
    assert relay.paths.count("/v1/bundler") == 1


async def test_register_is_not_called_when_signed_in(monkeypatch):
    from totalreclaw.client import TotalReclaw

    monkeypatch.setenv("TOTALRECLAW_SERVER_URL", RELAY)
    relay = Relay()
    client = TotalReclaw(
        recovery_phrase="abandon " * 11 + "about", server_url=RELAY, suppress_welcome=True)
    fake = _client(relay, client._signing_priv_key)
    client._relay = fake
    await client._ensure_registered()
    assert await client.register() == ""
    assert "/v1/register" not in relay.paths
    relay_without = Relay()
    relay_without.challenge_status = 404
    client._relay = _client(relay_without, client._signing_priv_key)
    client._registered = False
    await client._ensure_registered()
    assert relay_without.paths == ["/v1/auth/challenge", "/v1/register"]


def test_one_shot_commands_sign_out(monkeypatch):
    from totalreclaw import cli

    relay_login._open["tra_stg_x"] = RELAY
    sent: list = []
    monkeypatch.setattr(relay_login.httpx, "post",
                        lambda url, **kw: sent.append((url, kw["headers"]["Authorization"])))
    monkeypatch.setattr(cli, "_run", lambda argv: 0)
    assert cli.main([]) == 0
    assert sent == [(f"{RELAY}/v1/auth/logout", "Bearer tra_stg_x")]
    assert not relay_login._open


def test_signing_out_of_a_silent_relay_takes_a_second_at_most(monkeypatch):
    relay_login._open["tra_stg_x"] = RELAY
    stop = threading.Event()
    monkeypatch.setattr(relay_login.httpx, "post", lambda url, **kw: stop.wait(10))
    done = threading.Thread(target=relay_login.logout_all)
    done.start()
    done.join(3)
    assert not done.is_alive()
    stop.set()


async def test_a_refusal_as_too_old_at_sign_in_is_the_too_old_answer():
    from totalreclaw.relay import RelayClientTooOld

    relay = Relay()
    client = _client(relay)

    async def refuse(request):
        relay.paths.append(request.url.path)
        return httpx.Response(426, json={"error_code": "client_unsupported"})

    relay.handle = refuse
    client = _client(relay)
    with pytest.raises(RelayClientTooOld):
        await client.query_subgraph("{ x }", {})
    with pytest.raises(RelayClientTooOld):
        await client.query_subgraph("{ x }", {})
    assert relay.paths == ["/v1/auth/challenge"]


async def test_a_429_at_sign_in_is_waited_for_by_an_import():
    from totalreclaw.imports.relay_wait import refused_wait

    relay = Relay()
    client = _client(relay)

    async def busy(request):
        return httpx.Response(429, json={"error_code": "rate_limited", "retry_after": 30})

    relay.handle = busy
    client = _client(relay)
    with pytest.raises(httpx.HTTPStatusError) as first:
        await client.auth.header()
    first.value.nothing_sent = True
    assert refused_wait(first.value) == (True, 30.0)
    with pytest.raises(httpx.HTTPStatusError) as second:
        await client.auth.header()
    assert not hasattr(second.value, "nothing_sent")


async def test_every_request_of_the_client_carries_the_session(monkeypatch):
    from totalreclaw import client as client_module
    from totalreclaw.client import TotalReclaw

    relay = Relay()
    carried: dict = {}
    inner = relay.handle

    async def record(request):
        carried.setdefault(request.url.path, set()).add(request.headers.get("authorization"))
        return await inner(request)

    relay.handle = record
    transport = httpx.MockTransport(record)
    real = httpx.AsyncClient
    monkeypatch.setattr(client_module._httpx, "AsyncClient",
                        lambda **kw: real(transport=transport))
    client = TotalReclaw(
        recovery_phrase="abandon " * 11 + "about", server_url=RELAY, suppress_welcome=True)
    client._relay = _client(relay, client._signing_priv_key)
    await client.resolve_chain_id()
    await client._fetch_data_edge_address(None)
    for call in (client._relay.get_billing_status, client._relay.create_checkout):
        with pytest.raises(Exception):
            await call()
    await client._relay.submit_userop({"method": "eth_sendUserOperation"})
    await client._relay.query_subgraph("{ x }", {})
    wanted = {"/v1/billing/status", "/v1/billing/checkout", "/v1/bundler", "/v1/subgraph"}
    assert wanted <= set(carried)
    for path in wanted:
        assert carried[path] == {"Bearer tra_stg_1"}, path
