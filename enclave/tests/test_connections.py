"""Seeing and ending the connections of a vault, and the operator's stop (docs/specs/totalreclaw/hosted-connect.md)."""

from __future__ import annotations

import dataclasses
import json
import re
import threading
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest
import totalreclaw_core
from eth_account import Account
from eth_account.messages import encode_defunct
from eth_keys import KeyAPI
from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, send_keys
from tests.oauth_support import refresh_form
from tests.test_connect import ACCOUNT_A, browser, connect, post_bundle, rows, start
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.connect import signer_of
from totalreclaw_enclave.connections import CHALLENGE_TTL_S, SESSION_TTL_S, owner_text
from totalreclaw_enclave.operator_cli import Busy, patiently, poster, send
from totalreclaw_enclave.settings import Settings

FIXTURES = Path(__file__).resolve().parents[2] / "tests" / "parity" / "fixtures"
HOST = "127.0.0.1:8080"
PHRASE_OPERATOR = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above"


def key_of(phrase: str) -> bytes:
    return bytes.fromhex(bundle_of(phrase)["signing"]["private_key"].removeprefix("0x"))


def account_of(phrase: str) -> str:
    return str(bundle_of(phrase)["account"]["smart_account"]).lower()


@pytest.fixture
def settings(dev_settings: Settings) -> Settings:
    operator = totalreclaw_core.derive_eoa_address(PHRASE_OPERATOR).lower()
    return dataclasses.replace(dev_settings, allow_owner_eoa=True, operator_address=operator, max_vaults=2)


@pytest.fixture
def client(settings: Settings, clock: FixedClock) -> Iterator[TestClient]:
    with browser(settings, clock) as test_client:
        yield test_client


def sign(server: str, phrase: str, nonce: str) -> tuple[str, str]:
    """What the vault app signs. Returns the owner address and the signature."""
    signer = Account.from_key(key_of(phrase))
    owner = signer.address.lower()
    text = f"totalreclaw-connections-v1\nserver: {server}\nowner: {owner}\nnonce: {nonce}"
    return owner, "0x" + signer.sign_message(encode_defunct(text=text)).signature.hex().removeprefix("0x")


def new_nonce(client: TestClient) -> str:
    response = client.post("/connections/challenge", json={})
    assert response.status_code == 200 and response.json().keys() == {"v", "nonce"}, response.text
    nonce = str(response.json()["nonce"])
    assert re.fullmatch(r"[A-Za-z0-9_-]{22,64}", nonce)
    return nonce


def prove(client: TestClient, phrase: str, nonce: str, /, server: str = HOST, **change: Any) -> Any:
    owner, signature = sign(server, phrase, nonce)
    body = {"v": 1, "owner": owner, "nonce": nonce, "signature": signature}
    return client.post("/connections/session", json=body | change)


def signed_in(client: TestClient, phrase: str) -> dict[str, str]:
    """The header of the vault app after it proved that it has the key."""
    answer = prove(client, phrase, new_nonce(client)).json()
    assert answer.keys() == {"v", "token", "expires_in"} and answer["expires_in"] == SESSION_TTL_S
    assert re.fullmatch(r"[A-Za-z0-9_-]{22,64}", answer["token"])
    return {"authorization": f"Bearer {answer['token']}"}


def listed(client: TestClient, header: dict[str, str]) -> list[dict[str, Any]]:
    response = client.get("/connections", headers=header)
    assert response.status_code == 200, response.text
    return list(response.json()["connections"])


def sign_order(server: str, action: str, account: str, phrase: str, nonce: str) -> str:
    text = f"totalreclaw-operator-v1\nserver: {server}\naction: {action}\naccount: {account}\nnonce: {nonce}"
    signer = Account.from_key(key_of(phrase))
    return "0x" + signer.sign_message(encode_defunct(text=text)).signature.hex().removeprefix("0x")


def order_nonce(client: TestClient) -> str:
    return str(client.post("/operator/challenge", json={}).json()["nonce"])


def operate(client: TestClient, action: str, phrase: str = PHRASE_OPERATOR, account: str = ACCOUNT_A) -> Any:
    nonce = order_nonce(client)
    return order(client, action, nonce, sign_order(HOST, action, account, phrase, nonce), account=account)


def order(client: TestClient, action: str, nonce: str, signature: str, /, **change: Any) -> Any:
    body = {"v": 1, "action": action, "account": ACCOUNT_A, "nonce": nonce, "signature": signature}
    return client.post("/operator", json=body | change)


def refreshed(client: TestClient, tokens: dict[str, Any]) -> int:
    return client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])).status_code


def test_the_signature_is_the_one_of_the_vault_app() -> None:
    vector = json.loads((FIXTURES / "connections-signature-v1.json").read_text())
    for signature, signer in (
        (vector["signature"], vector["owner"]),
        ("0x" + "11" * 64 + "1b", None),
        ("0x" + "00" * 65, None),
    ):
        found = signer_of(owner_text(vector["server"], vector["owner"], vector["nonce"]), signature)
        assert found == signer or (signer is None and found != vector["owner"])


def test_the_owner_sees_the_connections_and_ends_one(client: TestClient, clock: FixedClock) -> None:
    first = connect(client, PHRASE_A)
    clock.advance(1000)
    second, other = connect(client, PHRASE_A), connect(client, PHRASE_B)
    now, header = clock.now(), signed_in(client, PHRASE_A)
    newest, oldest = listed(client, header)
    for entry, at in ((newest, now), (oldest, now - 1000)):
        assert entry == {"id": entry["id"], "assistant": "grok", "connected_at": at, "last_used_at": at}
    assert client.delete(f"/connections/{oldest['id']}", headers=header).status_code == 204
    assert [refreshed(client, tokens) for tokens in (first, second, other)] == [400, 200, 200]
    assert [entry["id"] for entry in listed(client, header)] == [newest["id"]]
    assert client.delete(f"/connections/{oldest['id']}", headers=header).status_code == 404


def test_the_keys_go_with_the_last_connection(client: TestClient) -> None:
    connect(client, PHRASE_A), connect(client, PHRASE_B)
    link, _verifier = start(client)
    way_back = send_keys(client, link, bundle_of(PHRASE_A), prefix=b"test")
    header = signed_in(client, PHRASE_A)
    [entry] = listed(client, header)
    response = client.delete(f"/connections/{entry['id']}", headers=header)
    assert (response.status_code, response.content) == (204, b"")
    assert [row["vault_id"] for row in rows(client, "SELECT vault_id FROM vaults")] == [account_of(PHRASE_B)]
    assert client.get(way_back).status_code == 400, "a sign-in that was not finished ends too"
    assert listed(client, header) == []
    assert connect(client, PHRASE_A)["token_type"] == "Bearer"


def test_an_owner_sees_and_ends_only_their_own(client: TestClient) -> None:
    tokens = connect(client, PHRASE_A)
    [entry] = listed(client, signed_in(client, PHRASE_A))
    other = signed_in(client, PHRASE_B)
    assert listed(client, other) == []
    assert client.delete(f"/connections/{entry['id']}", headers=other).status_code == 404
    assert refreshed(client, tokens) == 200


def test_a_nonce_counts_once_for_a_short_time_and_for_this_server(
    client: TestClient, clock: FixedClock
) -> None:
    connect(client, PHRASE_A)
    nonce = new_nonce(client)
    owner_b = sign(HOST, PHRASE_B, nonce)[0]
    assert prove(client, PHRASE_A, nonce, server="relay.example.org").status_code == 401
    assert prove(client, PHRASE_A, nonce, owner=owner_b).status_code == 401
    assert prove(client, PHRASE_A, "A" * len(nonce)).status_code == 401
    assert prove(client, PHRASE_A, nonce).status_code == 200
    assert prove(client, PHRASE_A, nonce).status_code == 401
    older, newer = new_nonce(client), new_nonce(client)
    assert prove(client, PHRASE_A, newer).status_code == 200
    assert prove(client, PHRASE_A, older).status_code == 401
    late = new_nonce(client)
    clock.advance(CHALLENGE_TTL_S)
    assert prove(client, PHRASE_A, late).status_code == 401


def test_a_token_ends_and_opens_nothing_else(client: TestClient, clock: FixedClock) -> None:
    tokens = connect(client, PHRASE_A)
    header = signed_in(client, PHRASE_A)
    token = header["authorization"].removeprefix("Bearer ")
    other_vault = ("A" if token[0] != "A" else "B") + token[1:]
    other_code = token[:-9] + ("A" if token[-9] != "A" else "B") + token[-8:]
    for wrong in (
        {},
        {"authorization": token},
        {"authorization": f"Bearer {other_vault}"},
        {"authorization": f"Bearer {other_code}"},
        {"authorization": f"Bearer {new_nonce(client)}"},
        {"authorization": f"Bearer {tokens['access_token']}"},
    ):
        assert client.get("/connections", headers=wrong).status_code == 401, wrong
        assert client.delete("/connections/x", headers=wrong).status_code == 401, wrong
    assert client.post("/mcp", json={}, headers=header).status_code == 401
    clock.advance(SESSION_TTL_S)
    assert client.get("/connections", headers=header).status_code == 401


def test_after_a_restart_old_nonces_and_tokens_are_void(settings: Settings, clock: FixedClock) -> None:
    with browser(settings, clock) as before, browser(settings, clock) as after:
        header, nonce = signed_in(before, PHRASE_A), new_nonce(before)
        assert after.get("/connections", headers=header).status_code == 401
        assert prove(after, PHRASE_A, nonce).status_code == 401


def test_the_operator_stops_one_vault_until_it_is_lifted(client: TestClient) -> None:
    tokens, other = connect(client, PHRASE_A), connect(client, PHRASE_B)
    assert operate(client, "stop").json() == {"stopped": True, "ended": 1}
    assert [refreshed(client, pair) for pair in (tokens, other)] == [400, 200]
    [vault] = rows(client, f"SELECT sealed_bundle, stopped_at FROM vaults WHERE vault_id = '{ACCOUNT_A}'")
    assert vault["sealed_bundle"] == b"" and vault["stopped_at"] is not None
    assert listed(client, signed_in(client, PHRASE_A)) == []
    assert operate(client, "resume", PHRASE_A).status_code == 403
    link, _verifier = start(client)
    assert post_bundle(client, link, bundle_of(PHRASE_A)).json() == {"error": "vault_stopped"}
    assert operate(client, "stop").json() == {"stopped": True, "ended": 0}

    assert operate(client, "resume").json() == {"stopped": False}
    assert connect(client, PHRASE_A)["token_type"] == "Bearer"
    audited = rows(client, "SELECT event FROM audit_log WHERE event LIKE 'vault.%'")
    assert [row["event"] for row in audited].count("vault.stopped") == 2
    assert [row["event"] for row in audited].count("vault.resumed") == 1


def test_a_vault_can_be_stopped_before_it_connects(client: TestClient) -> None:
    assert operate(client, "stop").json() == {"stopped": True, "ended": 0}
    link, _verifier = start(client)
    assert post_bundle(client, link, bundle_of(PHRASE_A)).json() == {"error": "vault_stopped"}


@pytest.mark.parametrize("action", ["stop", "resume"])
def test_the_operator_actions_need_the_operator_key(client: TestClient, action: str) -> None:
    tokens = connect(client, PHRASE_A)
    response = operate(client, action, PHRASE_A)
    assert (response.status_code, response.json()) == (403, {"error": "not_signed_by_the_operator"})
    assert refreshed(client, tokens) == 200


def test_without_an_operator_key_nobody_can_stop(settings: Settings, clock: FixedClock) -> None:
    with browser(dataclasses.replace(settings, operator_address=None), clock) as client:
        connect(client, PHRASE_A)
        assert operate(client, "stop").status_code == 403


def test_an_order_counts_once_for_one_action_one_vault_one_server_and_a_short_time(
    client: TestClient, clock: FixedClock
) -> None:
    def signed(action: str, nonce: str, server: str = HOST) -> str:
        return sign_order(server, action, ACCOUNT_A, PHRASE_OPERATOR, nonce)

    nonce = order_nonce(client)
    signature = signed("resume", nonce)
    for change in ({"action": "stop"}, {"account": account_of(PHRASE_B)}, {"nonce": order_nonce(client)}):
        response = order(client, "resume", nonce, signature, **change)
        assert (response.status_code, response.json()) == (403, {"error": "not_signed_by_the_operator"})
    assert order(client, "resume", nonce, signed("resume", nonce, "relay.example.org")).status_code == 403
    for foreign in ("A" * len(nonce), new_nonce(client)):
        assert order(client, "resume", foreign, signed("resume", foreign)).json() == {"error": "ask_again"}
    assert order(client, "resume", nonce, signature).status_code == 200
    assert order(client, "resume", nonce, signature).json() == {"error": "ask_again"}
    older, newer = order_nonce(client), order_nonce(client)
    assert order(client, "stop", newer, signed("stop", newer)).status_code == 200
    assert order(client, "resume", older, signed("resume", older)).status_code == 403
    late = order_nonce(client)
    clock.advance(CHALLENGE_TTL_S)
    assert order(client, "resume", late, signed("resume", late)).status_code == 403


def test_a_stop_of_a_changed_row_deletes_the_keys(client: TestClient) -> None:
    connect(client, PHRASE_A)
    assert client.portal is not None
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    client.portal.call(db.run, lambda conn: conn.execute("UPDATE vaults SET last_seen_at = last_seen_at + 1"))
    assert listed(client, signed_in(client, PHRASE_A)) == []
    assert operate(client, "stop").status_code == 200
    assert rows(client, "SELECT sealed_bundle FROM vaults") == [{"sealed_bundle": b""}]
    assert operate(client, "resume").json() == {"stopped": False}
    assert connect(client, PHRASE_A)["token_type"] == "Bearer"


def test_no_more_vaults_than_allowed(settings: Settings, clock: FixedClock) -> None:
    with browser(dataclasses.replace(settings, max_vaults=1), clock) as client:
        connect(client, PHRASE_A)
        link, _verifier = start(client)
        response = post_bundle(client, link, bundle_of(PHRASE_B))
        assert (response.status_code, response.json()) == (503, {"error": "full"})
        connect(client, PHRASE_A)  # a vault that is there may connect again
        header = signed_in(client, PHRASE_A)
        for entry in listed(client, header):
            client.delete(f"/connections/{entry['id']}", headers=header)
        connect(client, PHRASE_B)
        operate(client, "stop", account=account_of(PHRASE_B))
        connect(client, PHRASE_A)  # a stopped vault takes no place


@pytest.mark.parametrize("body", [{"v": 1}, [], "x"])
def test_a_challenge_takes_no_fields(client: TestClient, body: Any) -> None:
    response = client.post("/connections/challenge", json=body)
    assert (response.status_code, response.json()) == (400, {"error": "not_readable"})


@pytest.mark.parametrize(
    "change",
    [{"v": 2}, {"v": True}, {"owner": "0x12"}, {"owner": 5}, {"nonce": 1}, {"nonce": "a b"}]
    + [{"signature": "0x12"}, {"signature": ["x"]}, {"more": 1}],
)
def test_an_odd_proof_is_refused(client: TestClient, change: dict[str, Any]) -> None:
    response = prove(client, PHRASE_A, new_nonce(client), **change)
    assert (response.status_code, response.json()) == (400, {"error": "not_readable"})


@pytest.mark.parametrize(
    "change", [{"v": 2}, {"action": "delete"}, {"action": ["stop"]}, {"account": "0x1"}, {"more": 1}]
)
def test_an_odd_order_is_refused(client: TestClient, change: dict[str, Any]) -> None:
    response = order(client, "stop", order_nonce(client), "0x" + "11" * 65, **change)
    assert (response.status_code, response.json()) == (400, {"error": "not_readable"})


def test_only_the_page_of_the_app_may_read_the_answers(client: TestClient, settings: Settings) -> None:
    for path, method in (
        ("/connections/challenge", "POST"),
        ("/connections/session", "POST"),
        ("/connections", "GET"),
        ("/connections/x", "DELETE"),
        ("/operator", "POST"),
    ):
        for origin in (settings.spa_origin, "https://evil.example"):
            response = client.options(
                path,
                headers={
                    "origin": origin,
                    "access-control-request-method": method,
                    "access-control-request-headers": "authorization, content-type",
                },
            )
            expected = origin if origin == settings.spa_origin and path != "/operator" else None
            assert response.headers.get("access-control-allow-origin") == expected, (path, origin)
            if expected:
                assert method in response.headers["access-control-allow-methods"]
                assert "authorization" in response.headers["access-control-allow-headers"].lower()


def test_the_command_of_the_operator(client: TestClient) -> None:
    connect(client, PHRASE_A)

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        return dict(client.post(path, json=body).json())

    server, key = str(client.base_url), key_of(PHRASE_OPERATOR)
    assert send(server, "stop", ACCOUNT_A, key, post) == {"stopped": True, "ended": 1}
    assert send(server, "resume", ACCOUNT_A, key, post) == {"stopped": False}


def test_the_command_signs_nothing_for_a_nonce_that_adds_a_line() -> None:
    sent: list[str] = []

    def post(path: str, _body: dict[str, Any]) -> dict[str, Any]:
        sent.append(path)
        return {"v": 1, "nonce": "x\naction: stop"}

    with pytest.raises(SystemExit):
        send("https://enclave.example", "resume", ACCOUNT_A, key_of(PHRASE_OPERATOR), post)
    assert sent == ["/operator/challenge"]


def test_each_use_is_in_the_audit_log(client: TestClient) -> None:
    connect(client, PHRASE_A)
    operate(client, "resume")  # there was no stop
    header = signed_in(client, PHRASE_A)
    [entry] = listed(client, header)
    client.delete(f"/connections/{entry['id']}", headers=header)
    events = [row["event"] for row in rows(client, "SELECT event FROM audit_log ORDER BY rowid")]
    assert events.count("vault.resumed") == 1
    assert events[-2:] == ["oauth.grant.ended", "vault.keys.deleted"]


@pytest.mark.parametrize("stored", ["{", "5", "[5]", "[]"])
def test_a_changed_client_row_has_no_name(client: TestClient, stored: str) -> None:
    connect(client, PHRASE_A)
    assert client.portal is not None
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    client.portal.call(db.execute, "UPDATE oauth_clients SET redirect_uris = ?", (stored,))
    assert [entry["assistant"] for entry in listed(client, signed_in(client, PHRASE_A))] == [None]


def test_a_nonce_counts_once_also_before_the_vault_connects(client: TestClient) -> None:
    nonce = new_nonce(client)
    assert prove(client, PHRASE_A, nonce).status_code == 200
    connect(client, PHRASE_A)
    response = prove(client, PHRASE_A, nonce)
    assert (response.status_code, response.json()) == (401, {"error": "nonce_used"})


def test_the_used_nonces_fill_no_memory(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("totalreclaw_enclave.connections.MAX_USED_KEPT", 1)
    nonce = new_nonce(client)
    assert prove(client, PHRASE_A, nonce).status_code == 200
    assert prove(client, PHRASE_A, nonce).status_code == 401
    assert prove(client, PHRASE_B, new_nonce(client)).status_code == 200
    assert prove(client, PHRASE_A, nonce).status_code == 200


def test_only_a_few_signature_checks_may_wait(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("totalreclaw_enclave.connections.MAX_CHECKS_WAITING", 0)
    response = prove(client, PHRASE_A, new_nonce(client))
    assert (response.status_code, response.json()) == (503, {"error": "busy"})
    assert operate(client, "stop").json() == {"stopped": True, "ended": 0}


def test_the_place_of_a_check_is_free_again(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("totalreclaw_enclave.connections.MAX_CHECKS_WAITING", 1)
    for _ in range(3):
        assert prove(client, PHRASE_A, new_nonce(client)).status_code == 200


def test_a_check_that_hangs_does_not_hold_the_operator(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    hangs, go_on = threading.Event(), threading.Event()

    def check(text: str, signature: str) -> str | None:
        if text.startswith("totalreclaw-connections"):
            hangs.set()
            assert go_on.wait(10)
        return signer_of(text, signature)

    monkeypatch.setattr("totalreclaw_enclave.connect.signer_of", check)
    nonce = new_nonce(client)
    with ThreadPoolExecutor(1) as pool:
        owner = pool.submit(prove, client, PHRASE_A, nonce)
        try:
            assert hangs.wait(10)
            assert operate(client, "stop").status_code == 200 and not owner.done()
        finally:
            go_on.set()
        assert owner.result().status_code == 200


def test_the_fast_check_of_signatures_is_in_use() -> None:
    assert type(KeyAPI().backend).__name__ == "CoinCurveECCBackend"


def test_without_an_operator_a_broken_signature_is_nobody(settings: Settings, clock: FixedClock) -> None:
    with browser(dataclasses.replace(settings, operator_address=None), clock) as client:
        for signature in ("0x" + "00" * 65, "0x" + "ff" * 65):
            response = order(client, "stop", order_nonce(client), signature)
            assert (response.status_code, response.json()) == (403, {"error": "not_signed_by_the_operator"})


def test_a_nonce_stays_used_until_it_runs_out(client: TestClient, clock: FixedClock) -> None:
    nonce = new_nonce(client)
    assert prove(client, PHRASE_A, nonce).status_code == 200
    clock.advance(CHALLENGE_TTL_S - 1)
    assert prove(client, PHRASE_B, new_nonce(client)).status_code == 200
    assert prove(client, PHRASE_A, nonce).json() == {"error": "nonce_used"}


def test_the_nonces_of_owner_and_operator_are_apart(client: TestClient) -> None:
    nonce = order_nonce(client)
    assert prove(client, PHRASE_A, new_nonce(client)).status_code == 200
    signature = sign_order(HOST, "stop", ACCOUNT_A, PHRASE_OPERATOR, nonce)
    assert order(client, "stop", nonce, signature).status_code == 200


def test_keys_that_the_file_does_not_delete_are_not_reported_as_deleted(client: TestClient) -> None:
    connect(client, PHRASE_A)
    header = signed_in(client, PHRASE_A)
    [entry] = listed(client, header)
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    trigger = "CREATE TRIGGER keep BEFORE DELETE ON vaults BEGIN SELECT RAISE(IGNORE); END"
    assert client.portal is not None
    client.portal.call(db.run, lambda conn: conn.execute(trigger) and None)
    assert client.delete(f"/connections/{entry['id']}", headers=header).status_code == 500
    assert listed(client, header) == [entry]
    assert rows(client, "SELECT 1 FROM audit_log WHERE event = 'vault.keys.deleted'") == []


def test_which_answers_mean_try_again() -> None:
    answers = iter([200, 503, 429, 502, 403, 302, 0])

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["content-length"]))
            if (status := next(answers)) == 0:
                self.connection.close()
                return
            self.send_response(status)
            self.send_header("location", "/elsewhere")
            self.send_header("content-length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *_args: Any) -> None:
            pass

    with HTTPServer(("127.0.0.1", 0), Handler) as service:
        threading.Thread(target=service.serve_forever, daemon=True).start()
        post = poster(f"http://127.0.0.1:{service.server_address[1]}")
        assert post("/operator", {}) == {}
        for expected in (Busy, Busy, Busy, SystemExit, SystemExit, Busy):
            with pytest.raises(expected):
                post("/operator", {})
        service.shutdown()


def test_the_command_tries_again_when_the_service_is_busy(client: TestClient) -> None:
    waits: list[float] = []
    answers = iter([503, 429, None])

    def post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        if path == "/operator" and (status := next(answers)) is not None:
            raise Busy(f"refused ({status})")
        response = client.post(path, json=body)
        assert response.status_code == 200, response.text
        return dict(response.json())

    def stop() -> dict[str, Any]:
        return send(f"https://{HOST}", "stop", ACCOUNT_A, key_of(PHRASE_OPERATOR), post)

    assert patiently(stop, waits.append) == {"stopped": True, "ended": 0}
    assert len(waits) == 2

    def busy() -> dict[str, Any]:
        raise Busy("refused (503)")

    with pytest.raises(SystemExit, match="503"):
        patiently(busy, waits.append)
    assert 60 <= sum(waits) <= 180


def test_the_newest_is_first_also_within_one_second(client: TestClient) -> None:
    older, newer = connect(client, PHRASE_A), connect(client, PHRASE_A)
    header = signed_in(client, PHRASE_A)
    assert client.delete(f"/connections/{listed(client, header)[0]['id']}", headers=header).status_code == 204
    assert (refreshed(client, older), refreshed(client, newer)) == (200, 400)
