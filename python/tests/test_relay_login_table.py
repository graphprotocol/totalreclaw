"""The sign-in behaviour table all clients share (``login-session-v1.json``)."""
from __future__ import annotations

import asyncio
import json
import logging
import os
from pathlib import Path

import httpx
import pytest

from totalreclaw import relay_login
from totalreclaw.relay import RelayClient, reset_refusals

pytestmark = pytest.mark.sign_in

if not relay_login.can_sign():
    # CI builds the core of the branch: a skip there would hide the whole sign-in.
    if os.environ.get("CI"):
        raise RuntimeError("the core built in CI has no sign-in")
    pytest.skip("the installed core has no sign-in", allow_module_level=True)

TABLE = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/login-session-v1.json").read_text()
)
RELAY = "https://relay.example.test"
KEY = "11" * 32
ACCOUNT = "0x" + "11" * 20
_ROUTES = {"/v1/auth/challenge": "challenge", "/v1/auth/login": "login", "/v1/auth/logout": "logout"}


class Relay:
    def __init__(self) -> None:
        self.answers: dict = {}
        self.seen: dict[str, list] = {}

    def start(self, answers: dict) -> None:
        self.answers = {k: list(v) if isinstance(v, list) else v for k, v in answers.items()}
        self.seen = {}

    def answer(self, request: httpx.Request) -> httpx.Response:
        route = _ROUTES.get(request.url.path, "call")
        bearer = request.headers.get("authorization", "").removeprefix("Bearer ")
        name = "key" if bearer == KEY else bearer.removeprefix("tra_stg_")
        self.seen.setdefault(route, []).append(name)
        if route == "call" and "call_by_token" in self.answers:
            spec = self.answers["call_by_token"][name]
        else:
            assert self.answers.get(route), f"an answer too few on {route}"
            spec = self.answers[route].pop(0)
        if spec.get("network_error"):
            raise httpx.ConnectError("no network", request=request)
        return httpx.Response(spec["status"], json=spec["body"])

    async def handle(self, request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0)  # parallel calls overlap
        return self.answer(request)

    def left(self) -> dict:
        return {k: v for k, v in self.answers.items() if k != "call_by_token" and v}


async def _call(client: RelayClient, kind: str):
    if kind == "write":
        return await client.submit_userop({"method": "eth_sendUserOperation"})
    return await client.query_subgraph("{ x }", {})


def _result(exc: BaseException):
    if isinstance(exc, httpx.TransportError):
        return {"error_code": "unreachable"}
    code = relay_login.error_code(exc.response)
    if code is None and exc.response.status_code == 401:
        return {"error_code": "unauthorized"}
    return {"error_code": code or getattr(exc, "error_code", None)}


@pytest.mark.parametrize("case", TABLE["cases"], ids=[c["name"] for c in TABLE["cases"]])
async def test_case(case, monkeypatch, caplog):
    reset_refusals()
    relay_login._open.clear()
    if case.get("core_without_login"):
        monkeypatch.setattr(relay_login, "can_sign", lambda: False)
    now = [1000.0]
    slept: list[float] = []

    async def sleep(seconds: float) -> None:
        slept.append(seconds)

    relay = Relay()
    client = RelayClient(
        relay_url=RELAY, auth_key_hex=KEY, wallet_address=ACCOUNT, signing_key=b"\x22" * 32
    )
    client.auth._clock = lambda: now[0]
    client.auth._sleep = sleep
    client._http = None
    client._http_override = httpx.AsyncClient(transport=httpx.MockTransport(relay.handle))
    sync = httpx.Client(transport=httpx.MockTransport(relay.answer))
    monkeypatch.setattr(relay_login.httpx, "post", sync.post)
    caplog.set_level(logging.DEBUG, logger="totalreclaw")

    for index, step in enumerate(case["steps"]):
        where = f"step {index}"
        expect = step["expect"]
        now[0] += step["after_seconds"]
        relay.start(step["relay"])
        slept.clear()
        caplog.clear()
        if step.get("close"):
            relay_login.logout_all()
            assert relay.seen.get("logout", []) == [
                n for n in expect["logout_authorization"]
            ], where
            assert not relay.left(), where
            continue
        outcomes = await asyncio.gather(
            *[_call(client, step["kind"]) for _ in range(step["calls"])], return_exceptions=True
        )
        assert not relay.left(), f"{where}: answers left over {relay.left()}"
        sent = relay.seen.get("call", [])
        wanted = expect["call_authorization"]
        if step["calls"] > 1:
            assert sorted(sent) == sorted(wanted), where
        else:
            assert sent == wanted, where
        assert len(relay.seen.get("challenge", [])) == expect["challenges"], where
        assert len(relay.seen.get("login", [])) == expect["logins"], where
        if "login_authorization" in expect:
            assert relay.seen["login"] == expect["login_authorization"], where
        else:
            assert all(n == "" for n in relay.seen.get("login", [])), where
        errors = [o for o in outcomes if isinstance(o, BaseException)]
        if expect["result"] == "ok":
            assert not errors, f"{where}: {errors[:1]}"
        else:
            assert len(errors) == len(outcomes), where
            assert _result(errors[0]) == expect["result"], f"{where}: {errors[0]!r}"
        mode = {"session": "session", "legacy": "recovery key", "none": "not signed in yet"}
        assert client.auth.kind == mode[expect["mode"]], where
        text = caplog.text + " ".join(
            f"{e} {getattr(e, 'user_text', '')}" for e in errors
        )
        for part in expect.get("text_contains", []):
            assert part in text, f"{where}: {part!r} not in {text!r}"
        for secret in ("tra_stg_", KEY, "22" * 32):
            assert secret not in text, where
        if "log_lines" in expect:
            lines = [r for r in caplog.records if r.name == "totalreclaw.relay_login" and r.levelno >= logging.INFO]
            assert len(lines) == expect["log_lines"], f"{where}: {[r.getMessage() for r in lines]}"
        assert slept == expect.get("sleeps", []), where
