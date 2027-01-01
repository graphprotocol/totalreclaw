"""The routes of the connect page and the way back, over HTTP (docs/specs/totalreclaw/hosted-connect.md)."""

from __future__ import annotations

import asyncio
import dataclasses
import io
import json
from collections.abc import Iterator
from typing import Any

import pytest
from starlette.testclient import TestClient

from tests.connect_page import (
    PHRASE_A,
    PHRASE_B,
    bundle_of,
    check_offer,
    envelope,
    send_keys,
    session_of,
)
from tests.oauth_support import (
    SEALER,
    FixedAttestor,
    authorize_params,
    build_oauth_app,
    code_form,
    pkce_pair,
    refresh_form,
    signed_rows,
)
from tests.support import staging_env
from totalreclaw_enclave import connect as connect_module
from totalreclaw_enclave.attestation import AttestorError, DevAttestor, attestor_for
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.connect import (
    MAX_COMPLETE_BYTES,
    MAX_QUOTES_AT_ONCE,
    MAX_QUOTES_WAITING,
    PROOF_TTL_S,
    Proofs,
    Refused,
    bundle_aad,
    connect_subsystem,
)
from totalreclaw_enclave.deps import NotConfiguredError, build_deps
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.oauth.policy import (
    ASSISTANTS,
    CONNECT_SESSION_TTL_S,
    REDIRECT_URI_ALLOWLIST,
    assistant_of,
)
from totalreclaw_enclave.oauth.routes import build_oauth_server
from totalreclaw_enclave.settings import Settings, load_settings

ACCOUNT_A = "0x2c0cf74b2b76110708ca431796367779e3738250"  # tests/parity/fixtures/derived-bundle-v1.json


@pytest.fixture
def settings(dev_settings: Settings) -> Settings:
    return dataclasses.replace(dev_settings, allow_owner_eoa=True)


@pytest.fixture
def client(settings: Settings, clock: FixedClock) -> Iterator[TestClient]:
    with browser(settings, clock) as test_client:
        yield test_client


def browser(settings: Settings, clock: FixedClock) -> TestClient:
    # https: the browser sends the __Host- cookie back only there.
    return TestClient(
        build_oauth_app(settings, clock),
        base_url=settings.public_url.replace("http://", "https://"),
        follow_redirects=False,
    )


def start(client: TestClient, **overrides: str) -> tuple[str, str]:
    """A host opens the sign-in. Returns ``(connect link, code verifier)``."""
    verifier, challenge = pkce_pair()
    response = client.get("/oauth/authorize", params=authorize_params("grok", challenge, **overrides))
    assert response.status_code == 302
    return response.headers["location"], verifier


def offer_of(client: TestClient, link: str) -> tuple[str, dict[str, str]]:
    session_id = session_of(link)
    response = client.get(f"/connect/{session_id}/attestation")
    assert response.status_code == 200
    return session_id, response.json()


def post_bundle(client: TestClient, link: str, bundle: dict[str, Any] | bytes) -> Any:
    session_id, offer = offer_of(client, link)
    plaintext = bundle if isinstance(bundle, bytes) else json.dumps(bundle).encode()
    return client.post(
        f"/connect/{session_id}/complete", json=envelope(session_id, offer["eph_pub"], plaintext)
    )


def rows(client: TestClient, sql: str) -> list[dict[str, Any]]:
    assert client.portal is not None
    found = client.portal.call(client.app.state.deps.db.fetchall, sql)  # type: ignore[attr-defined]
    return [dict(row) for row in found]


def connect(client: TestClient, phrase: str, **request: str) -> dict[str, Any]:
    """The whole way, from the host's first request to its tokens."""
    link, verifier = start(client, **request)
    back = client.get(send_keys(client, link, bundle_of(phrase), prefix=b"test"))
    assert back.status_code == 302
    code = back.headers["location"].split("code=")[1].split("&")[0]
    tokens: dict[str, Any] = client.post("/oauth/token", data=code_form(code, verifier)).json()
    return tokens


def test_a_vault_is_connected_from_start_to_end(client: TestClient, clock: FixedClock) -> None:
    tokens = connect(client, PHRASE_A)
    assert tokens["token_type"] == "Bearer"
    [vault] = rows(client, "SELECT * FROM vaults")
    assert vault["vault_id"] == ACCOUNT_A and vault["signing_kind"] == "owner-eoa"
    opened = json.loads(SEALER.open_for_vault(ACCOUNT_A, vault["sealed_bundle"], aad=bundle_aad(ACCOUNT_A)))
    assert opened["vault"] == bundle_of(PHRASE_A)["vault"]
    [session] = rows(client, "SELECT status, sealed_eph_priv FROM connect_sessions")
    assert session == {"status": "code_issued", "sealed_eph_priv": None}


def test_the_cookie_ends_with_the_sign_in(client: TestClient) -> None:
    link, _verifier = start(client, state="s p")
    back = client.get(send_keys(client, link, bundle_of(PHRASE_A), prefix=b"test"))
    assert "Max-Age=0" in back.headers["set-cookie"]
    assert back.headers["location"].endswith("&state=s+p")
    assert back.headers["cache-control"] == "no-store" and back.headers["referrer-policy"] == "no-referrer"


def test_two_vaults_get_their_own_tokens(client: TestClient) -> None:
    connect(client, PHRASE_A)
    connect(client, PHRASE_B)
    found = rows(client, "SELECT vault_id, grant_id FROM grants JOIN vaults USING (vault_id)")
    assert len({row["vault_id"] for row in found}) == len({row["grant_id"] for row in found}) == 2


def test_the_offer_stays_the_same_and_differs_per_session(client: TestClient) -> None:
    first, _ = start(client)
    session_id, offer = offer_of(client, first)
    check_offer(session_id, offer, prefix=b"test")
    assert offer_of(client, first)[1] == offer
    other = offer_of(client, start(client)[0])[1]
    assert other["eph_pub"] != offer["eph_pub"] and other["nonce"] != offer["nonce"]


def test_a_forwarded_link_connects_nobody(client: TestClient, settings: Settings, clock: FixedClock) -> None:
    """One browser starts, another one sends its keys and follows the link back: no code for either."""
    link, _verifier = start(client)
    cookies = dict(client.cookies)
    client.cookies.clear()  # the other person's browser
    back = send_keys(client, link, bundle_of(PHRASE_A), prefix=b"test")
    refused = client.get(back)
    assert refused.status_code == 400 and "location" not in refused.headers
    client.cookies.update(cookies)  # the browser that started has no continue token, and now it is too late
    assert client.get(back).status_code == 400
    assert rows(client, "SELECT * FROM auth_codes") == []


@pytest.mark.parametrize("step", ["attestation", "collateral", "complete"])
def test_unknown_and_expired_sessions_are_404(client: TestClient, clock: FixedClock, step: str) -> None:
    link, _verifier = start(client)
    session_id, offer = offer_of(client, link)
    body = envelope(session_id, offer["eph_pub"], b"{}")

    def call(cs: str) -> int:
        path = f"/connect/{cs}/{step}"
        return (client.post(path, json=body) if step == "complete" else client.get(path)).status_code

    clock.advance(CONNECT_SESSION_TTL_S)
    assert [call(cs) for cs in (session_id, "A" * 22, "x", "%00" * 22)] == [404] * 4


def test_a_session_takes_keys_once(client: TestClient) -> None:
    link, _verifier = start(client)
    session_id, offer = offer_of(client, link)
    assert post_bundle(client, link, bundle_of(PHRASE_A)).status_code == 200
    body = envelope(session_id, offer["eph_pub"], json.dumps(bundle_of(PHRASE_B)).encode())
    again = client.post(f"/connect/{session_id}/complete", json=body)
    assert again.status_code == 409
    assert client.get(f"/connect/{session_id}/attestation").status_code == 410


def changed(path: str, value: Any) -> dict[str, Any]:
    bundle = bundle_of(PHRASE_A)
    *parents, name = path.split(".")
    part = bundle
    for parent in parents:
        part = part[parent]
    part[name] = value
    return bundle


@pytest.mark.parametrize(
    "bundle",
    [
        b"not json",
        b"\xff",
        b"[]",
        changed("mnemonic", PHRASE_A),
        changed("signing.seed", "00" * 64),
        changed("schema", "other"),
        changed("signing.kind", "session-key"),
        changed("signing.private_key", "11" * 32),
        changed("vault.encryption_key", "short"),
        changed("account.chain_id", 84532),
        changed("account.smart_account", bundle_of(PHRASE_B)["account"]["smart_account"]),
    ],
)
def test_a_bundle_that_does_not_fit_is_refused(client: TestClient, bundle: dict[str, Any] | bytes) -> None:
    link, _verifier = start(client)
    assert post_bundle(client, link, bundle).status_code == 422
    assert rows(client, "SELECT * FROM vaults") == []
    # The session is still open: the page may try again.
    assert post_bundle(client, link, bundle_of(PHRASE_A)).status_code == 200


def test_the_owner_key_needs_the_setting(dev_settings: Settings, clock: FixedClock) -> None:
    with browser(dev_settings, clock) as client:
        link, _verifier = start(client)
        response = post_bundle(client, link, bundle_of(PHRASE_A))
        assert (response.status_code, response.json()) == (422, {"error": "signing_kind_not_accepted"})


def test_wrong_envelopes_are_refused(client: TestClient) -> None:
    link, _verifier = start(client)
    session_id, offer = offer_of(client, link)
    path = f"/connect/{session_id}/complete"
    good = envelope(session_id, offer["eph_pub"], json.dumps(bundle_of(PHRASE_A)).encode())
    other = envelope("B" * 22, offer["eph_pub"], json.dumps(bundle_of(PHRASE_A)).encode())
    wrong: list[Any] = [
        {**good, "v": 1},
        {**good, "payload_type": "mnemonic"},
        {**good, "more": "x"},
        {**good, "nonce": "AA"},
        {**good, "client_pubkey": "A" * 43},  # a point that gives no secret
        {**good, "ciphertext": good["ciphertext"][:-2] + "AA"},
        {**good, "ciphertext": 5},
        other,
        [],
    ]
    assert [client.post(path, json=body).status_code for body in wrong] == [400] * len(wrong)
    assert client.post(path, content=json.dumps(good)).status_code == 415
    large = {**good, "ciphertext": "A" * MAX_COMPLETE_BYTES}
    assert client.post(path, json=large).status_code == 413
    assert client.post(path, json=good).status_code == 200


def test_keys_before_the_proof_are_refused(client: TestClient) -> None:
    session_id = session_of(start(client)[0])
    body = envelope(
        session_id,
        envelope(session_id, "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08", b"")["client_pubkey"],
        b"{}",
    )
    response = client.post(f"/connect/{session_id}/complete", json=body)
    assert (response.status_code, response.json()) == (400, {"error": "no_attestation_yet"})


def test_only_the_connect_page_may_read_the_answers(client: TestClient, settings: Settings) -> None:
    session_id = session_of(start(client)[0])
    path = f"/connect/{session_id}/attestation"
    page = client.get(path, headers={"Origin": settings.spa_origin})
    assert page.headers["access-control-allow-origin"] == settings.spa_origin
    assert "access-control-allow-credentials" not in page.headers and "Origin" in page.headers["vary"]
    assert (
        "access-control-allow-origin" not in client.get(path, headers={"Origin": "https://evil.test"}).headers
    )
    # An error can be read too: the page tells a 404 from a refusal.
    missing = client.get(f"/connect/{'A' * 22}/attestation", headers={"Origin": settings.spa_origin})
    assert missing.status_code == 404 and "access-control-allow-origin" in missing.headers

    ask = {"Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
    complete = f"/connect/{session_id}/complete"
    assert client.options(complete, headers={**ask, "Origin": settings.spa_origin}).status_code == 200
    assert client.options(complete, headers={**ask, "Origin": "https://evil.test"}).status_code == 400
    back = client.get("/oauth/authorize/continue", headers={"Origin": settings.spa_origin})
    assert back.status_code == 400 and "access-control-allow-origin" not in back.headers
    assert client.options(path, headers={"Origin": settings.spa_origin}).status_code == 405


def test_a_stopped_vault_cannot_connect(client: TestClient, clock: FixedClock) -> None:
    connect(client, PHRASE_A)
    deps = client.app.state.deps  # type: ignore[attr-defined]
    store = signed_rows(deps.db, clock)

    def stop(conn: Any) -> None:
        row = store.read_one(conn, "vaults", ACCOUNT_A)
        assert row is not None
        store.update(conn, "vaults", row, stopped_at=clock.now())

    assert client.portal is not None
    client.portal.call(deps.db.run, stop)
    link, _verifier = start(client)
    response = post_bundle(client, link, bundle_of(PHRASE_A))
    assert (response.status_code, response.json()) == (403, {"error": "vault_stopped"})

    # Its keys go when nothing uses them; the stop stays.
    clock.advance(366 * 86400)
    assert client.portal.call(build_oauth_server(deps).tokens.sweep_vaults) == 1
    [vault] = rows(client, "SELECT vault_id, sealed_bundle, stopped_at FROM vaults")
    assert vault["sealed_bundle"] == b"" and vault["stopped_at"] is not None
    assert client.portal.call(build_oauth_server(deps).tokens.sweep_vaults) == 0
    assert post_bundle(client, start(client)[0], bundle_of(PHRASE_A)).status_code == 403


def test_keys_are_deleted_when_no_connection_uses_them(client: TestClient, clock: FixedClock) -> None:
    sweep = build_oauth_server(client.app.state.deps).tokens.sweep_vaults  # type: ignore[attr-defined]
    assert client.portal is not None
    tokens = connect(client, PHRASE_A)
    assert client.portal.call(sweep) == 0
    newer = client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])).json()
    clock.advance(2 * 3600)  # only the refresh token is still valid
    assert client.portal.call(sweep) == 0

    # Keys that were sent, but the sign-in was not finished.
    post_bundle(client, start(client)[0], bundle_of(PHRASE_B))
    assert client.portal.call(sweep) == 0
    clock.advance(CONNECT_SESSION_TTL_S)
    assert client.portal.call(sweep) == 1

    client.post("/oauth/revoke", data={"token": newer["refresh_token"], "client_id": "grok"})
    assert client.portal.call(sweep) == 1
    assert rows(client, "SELECT * FROM vaults") == []


def test_nothing_of_the_keys_reaches_the_log(
    settings: Settings, clock: FixedClock, restore_logging: None
) -> None:
    stream = io.StringIO()
    configure_logging("DEBUG", stream=stream)
    bundle = bundle_of(PHRASE_A)
    with browser(settings, clock) as client:
        link, _verifier = start(client)
        post_bundle(client, link, changed("account.chain_id", 1))
        assert client.get(send_keys(client, link, bundle, prefix=b"test")).status_code == 302
        client.get("/oauth/authorize/continue?cs=" + session_of(link) + "&ct=" + "A" * 43)
        audit = json.dumps(rows(client, "SELECT event, details FROM audit_log"))
    output = (stream.getvalue() + audit).lower()
    assert "connect.completed" in output and "vault.keys.stored" in output
    secrets = [
        *bundle["vault"].values(),
        bundle["signing"]["private_key"],
        bundle["signing"]["address"],
        ACCOUNT_A,
    ]
    for secret in [*secrets, session_of(link)]:
        assert secret.lower() not in output


def test_the_dev_proof_is_for_dev_only(tmp_path: Any, dev_settings: Settings, clock: FixedClock) -> None:
    staging = load_settings(staging_env(tmp_path))
    with pytest.raises(AttestorError):
        DevAttestor(staging)
    with pytest.raises(AttestorError):
        attestor_for(staging)
    subsystem = connect_subsystem(DevAttestor(dev_settings))
    with pytest.raises(NotConfiguredError):
        subsystem.routes(staging, build_deps(staging, clock=clock, sealer=SEALER))


def test_an_altered_vault_row_stays_and_refuses(client: TestClient, clock: FixedClock) -> None:
    connect(client, PHRASE_A)
    deps = client.app.state.deps  # type: ignore[attr-defined]
    assert client.portal is not None
    client.portal.call(deps.db.execute, "UPDATE vaults SET last_seen_at = last_seen_at + 1")
    clock.advance(366 * 86400)
    assert client.portal.call(build_oauth_server(deps).tokens.sweep_vaults) == 0
    for _ in range(2):
        response = post_bundle(client, start(client)[0], bundle_of(PHRASE_A))
        assert (response.status_code, response.json()) == (403, {"error": "vault_stopped"})
    assert len(rows(client, "SELECT * FROM vaults")) == 1


def test_an_altered_row_is_audited_although_the_request_is_refused(client: TestClient) -> None:
    link, _verifier = start(client)
    assert client.portal is not None
    deps = client.app.state.deps  # type: ignore[attr-defined]
    client.portal.call(deps.db.execute, "UPDATE connect_sessions SET expires_at = expires_at + 1")
    assert client.get(f"/connect/{session_of(link)}/attestation").status_code == 404
    assert len(rows(client, "SELECT * FROM audit_log WHERE event = 'db.row.refused'")) == 1


def test_a_lowered_maximum_age_also_deletes_the_keys(settings: Settings, clock: FixedClock) -> None:
    with browser(settings, clock) as client:
        connect(client, PHRASE_A)
    clock.advance(3 * 86400)
    with browser(dataclasses.replace(settings, grant_max_age_days=2), clock) as client:
        assert client.portal is not None
        client.portal.call(build_oauth_server(client.app.state.deps).tokens.sweep_vaults)  # type: ignore[attr-defined]
        assert rows(client, "SELECT * FROM vaults") == []


def test_a_failed_proof_is_an_answer_that_the_page_can_read(
    client: TestClient, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = f"/connect/{session_of(start(client)[0])}/attestation"

    async def broken(*_args: object) -> None:
        raise RuntimeError("no device")

    with monkeypatch.context() as patch:
        patch.setattr(FixedAttestor, "quote", broken)
        failed = client.get(path, headers={"Origin": settings.spa_origin})
        assert (failed.status_code, failed.json()) == (503, {"error": "no_proof"})
        assert failed.headers["access-control-allow-origin"] == settings.spa_origin
    assert client.get(path).status_code == 200


def test_the_proof_names_the_assistant_of_the_callback(client: TestClient) -> None:
    session_id = session_of(start(client)[0])
    offer = client.get(f"/connect/{session_id}/attestation").json()
    assert offer["assistant"] == "grok"
    check_offer(session_id, offer, prefix=b"test")
    asked = client.get(f"/connect/{session_id}/attestation?assistant=muse").json()
    assert asked == offer


def test_every_allowed_callback_has_an_assistant() -> None:
    assert {assistant_of((uri,)) for uri in REDIRECT_URI_ALLOWLIST} == {"grok"}
    assert set(ASSISTANTS) <= {"grok", "muse"}
    assert assistant_of(()) is None and assistant_of(("https://elsewhere.example/cb",)) is None


async def test_a_proof_that_never_comes_frees_its_place(
    clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(connect_module, "PROOF_TIMEOUT_S", 0.05)
    proofs, never = Proofs(clock), asyncio.Event()

    async def hangs() -> None:
        await never.wait()

    stuck = [asyncio.create_task(proofs.get(b"%d" % n, hangs)) for n in range(MAX_QUOTES_AT_ONCE)]
    for task in stuck:
        with pytest.raises(Refused) as info:
            await asyncio.wait_for(task, 5)
        assert info.value.reason == "no_proof"

    async def make() -> int:
        return 1

    assert await asyncio.wait_for(proofs.get(b"later", make), 5) == 1


async def test_a_proof_is_made_once_and_the_line_has_an_end(clock: FixedClock) -> None:
    proofs, go, made = Proofs(clock), asyncio.Event(), []

    async def make() -> int:
        made.append(1)
        await go.wait()
        return len(made)

    same = [asyncio.create_task(proofs.get(b"one", make)) for _ in range(200)]
    await asyncio.sleep(0)
    others = [asyncio.create_task(proofs.get(b"%d" % n, make)) for n in range(MAX_QUOTES_WAITING - 1)]
    await asyncio.sleep(0)
    with pytest.raises(Refused) as info:
        await proofs.get(b"another", make)
    assert (info.value.status, info.value.reason) == (503, "busy")
    go.set()
    assert len(set(await asyncio.gather(*same))) == 1
    await asyncio.gather(*others)
    assert len(made) == MAX_QUOTES_WAITING
    assert await proofs.get(b"one", make) and len(made) == MAX_QUOTES_WAITING
    clock.advance(PROOF_TTL_S)
    await proofs.get(b"one", make)
    assert len(made) == MAX_QUOTES_WAITING + 1
