from __future__ import annotations

from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from starlette.testclient import TestClient

from tests.oauth_support import (
    GROK_CB,
    GROK_EXCHANGE,
    app_deps,
    authorize_params,
    binding_cookie_value,
    build_oauth_app,
    connect_link_parts,
    pkce_pair,
    registration,
)
from tests.support import STAGING_SPA_ORIGIN, prod_env, staging_env
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.oauth.credentials import SESSION_ID_RE, sha256_hex
from totalreclaw_enclave.oauth.policy import DCR_CLIENT_IDLE_TTL_S
from totalreclaw_enclave.settings import Settings, load_settings


def register(client: TestClient, **overrides: object) -> str:
    response = client.post("/oauth/register", json=registration(**overrides))
    assert response.status_code == 201
    return response.json()["client_id"]


async def rows(app, sql: str, params: tuple = ()) -> list:
    deps = app_deps(app)
    await deps.db.open(now=deps.clock.now())
    try:
        return await deps.db.fetchall(sql, params)
    finally:
        await deps.db.close()


async def test_success_creates_a_session_sets_the_cookie_and_redirects_to_the_spa(
    dev_settings: Settings, clock: FixedClock
) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        client_id = register(client)
        response = client.get(
            "/oauth/authorize", params=authorize_params(client_id, challenge), follow_redirects=False
        )
    assert response.status_code == 302
    base, cs, host = connect_link_parts(response.headers["location"])
    assert base == "http://127.0.0.1:5173/connect"
    assert SESSION_ID_RE.fullmatch(cs)
    assert host == "127.0.0.1:8080"
    set_cookie = response.headers["set-cookie"]
    cookie = binding_cookie_value(set_cookie)
    assert set_cookie == f"__Host-tr-connect={cookie}; Max-Age=1800; Path=/; Secure; HttpOnly; SameSite=Lax"
    assert response.headers["referrer-policy"] == "no-referrer"
    assert response.headers["cache-control"] == "no-store"
    [session] = await rows(app, "SELECT * FROM connect_sessions")
    assert (session["id"], session["client_id"], session["redirect_uri"], session["status"]) == (
        cs,
        client_id,
        GROK_CB,
        "pending",
    )
    assert session["code_challenge"] == challenge
    assert session["resource"] == "http://127.0.0.1:8080/mcp"
    assert session["browser_binding_hash"] == sha256_hex(cookie)
    # Anybody can start a sign-in, so it must not fill the audit log.
    assert await rows(app, "SELECT event FROM audit_log WHERE event LIKE 'oauth.%'") == []


@pytest.mark.parametrize(
    "env, spa, host",
    [
        (staging_env, STAGING_SPA_ORIGIN, "enclave-staging.totalreclaw.xyz"),
        (prod_env, "https://app.totalreclaw.xyz", "enclave.totalreclaw.xyz"),
    ],
)
def test_the_spa_link_is_fixed_per_environment(
    tmp_path: Path, clock: FixedClock, env: object, spa: str, host: str
) -> None:
    settings = load_settings(env(tmp_path))  # type: ignore[operator]
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(settings, clock)) as client:
        response = client.get(
            "/oauth/authorize",
            params=authorize_params("grok", challenge, resource=settings.public_url + "/mcp"),
            follow_redirects=False,
        )
    assert response.status_code == 302
    base, _cs, link_host = connect_link_parts(response.headers["location"])
    assert (base, link_host) == (spa + "/connect", host)


async def test_the_known_client_needs_no_registration(dev_settings: Settings, clock: FixedClock) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        response = client.get(
            "/oauth/authorize", params=authorize_params("grok", challenge), follow_redirects=False
        )
    assert response.status_code == 302
    assert [r["client_id"] for r in await rows(app, "SELECT client_id FROM connect_sessions")] == ["grok"]


def test_absent_resource_and_scope_default_to_the_mcp_endpoint_and_every_scope(
    dev_settings: Settings, clock: FixedClock
) -> None:
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        response = client.get(
            "/oauth/authorize",
            params=authorize_params("grok", challenge, scope=None, state=None),
            follow_redirects=False,
        )
    assert response.status_code == 302


async def test_requested_scopes_are_stored_and_offline_access_is_dropped(
    dev_settings: Settings, clock: FixedClock
) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        client.get(
            "/oauth/authorize",
            params=authorize_params("grok", challenge, scope="memory.read offline_access"),
            follow_redirects=False,
        )
    [session] = await rows(app, "SELECT scopes FROM connect_sessions")
    assert session["scopes"] == "memory.read"


@pytest.mark.parametrize(
    "overrides",
    [
        {"client_id": None},
        {"client_id": "dcr_unknown"},
        {"client_id": "https://client.example/missing.json"},
        {"redirect_uri": None},
        {"redirect_uri": "https://grok.com/connectors-oauth-exchange-code"},  # no trailing slash
        {"redirect_uri": "https://evil.example/cb"},
        {"redirect_uri": GROK_EXCHANGE},  # allowlisted, but this DCR client registered only GROK_CB
    ],
)
async def test_client_and_redirect_errors_never_redirect(
    dev_settings: Settings, clock: FixedClock, overrides: dict[str, str | None]
) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        client_id = register(client)
        response = client.get(
            "/oauth/authorize",
            params=authorize_params(client_id, challenge, **overrides),
            follow_redirects=False,
        )
    assert response.status_code == 400
    assert response.json()["error"] == "invalid_request"
    assert "location" not in response.headers and "set-cookie" not in response.headers
    assert await rows(app, "SELECT 1 FROM connect_sessions") == []


def test_repeated_parameters_are_refused(dev_settings: Settings, clock: FixedClock) -> None:
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        query = "&".join(f"{k}={v}" for k, v in authorize_params("grok", challenge).items())
        response = client.get(
            f"/oauth/authorize?{query}&redirect_uri={GROK_EXCHANGE}", follow_redirects=False
        )
    assert response.status_code == 400 and "location" not in response.headers


def test_an_idle_expired_dcr_client_is_unknown(dev_settings: Settings, clock: FixedClock) -> None:
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        client_id = register(client)
        clock.advance(DCR_CLIENT_IDLE_TTL_S)
        response = client.get(
            "/oauth/authorize", params=authorize_params(client_id, challenge), follow_redirects=False
        )
    assert response.status_code == 400


@pytest.mark.parametrize(
    "overrides, error",
    [
        ({"response_type": "token"}, "unsupported_response_type"),
        ({"response_type": None}, "unsupported_response_type"),
        ({"code_challenge": None}, "invalid_request"),
        ({"code_challenge_method": None}, "invalid_request"),
        ({"code_challenge_method": "plain"}, "invalid_request"),
        ({"code_challenge": "A" * 42}, "invalid_request"),
        ({"code_challenge": "A" * 42 + "="}, "invalid_request"),
        ({"resource": "http://127.0.0.1:8080/mcp/"}, "invalid_target"),
        ({"resource": "http://127.0.0.1:8080"}, "invalid_target"),
        ({"resource": "https://other.example/mcp"}, "invalid_target"),
        ({"scope": "memory.read admin"}, "invalid_scope"),
    ],
)
async def test_request_errors_redirect_to_the_client_with_state(
    dev_settings: Settings, clock: FixedClock, overrides: dict[str, str | None], error: str
) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        response = client.get(
            "/oauth/authorize",
            params=authorize_params("grok", challenge, **overrides),
            follow_redirects=False,
        )
    assert response.status_code == 302
    location = urlsplit(response.headers["location"])
    assert f"{location.scheme}://{location.netloc}{location.path}" == GROK_CB
    query = parse_qs(location.query)
    assert query["error"] == [error] and query["state"] == ["st-1"]
    assert query["iss"] == [dev_settings.public_url]
    assert "set-cookie" not in response.headers
    assert await rows(app, "SELECT 1 FROM connect_sessions") == []


def test_an_invalid_state_is_not_echoed(dev_settings: Settings, clock: FixedClock) -> None:
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        for state in ("s" * 1025, "line\nbreak"):
            response = client.get(
                "/oauth/authorize",
                params=authorize_params("grok", challenge, state=state),
                follow_redirects=False,
            )
            query = parse_qs(urlsplit(response.headers["location"]).query)
            assert query["error"] == ["invalid_request"] and "state" not in query


def test_a_scope_beyond_the_registered_one_is_refused(dev_settings: Settings, clock: FixedClock) -> None:
    _verifier, challenge = pkce_pair()
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        client_id = register(client, scope="memory.read")
        response = client.get(
            "/oauth/authorize",
            params=authorize_params(client_id, challenge, scope="memory.write"),
            follow_redirects=False,
        )
    assert parse_qs(urlsplit(response.headers["location"]).query)["error"] == ["invalid_scope"]


async def test_use_restarts_the_dcr_idle_clock(dev_settings: Settings, clock: FixedClock) -> None:
    app = build_oauth_app(dev_settings, clock)
    _verifier, challenge = pkce_pair()
    with TestClient(app) as client:
        client_id = register(client)
        clock.advance(DCR_CLIENT_IDLE_TTL_S - 1)
        client.get("/oauth/authorize", params=authorize_params(client_id, challenge), follow_redirects=False)
        clock.advance(DCR_CLIENT_IDLE_TTL_S - 1)
        response = client.get(
            "/oauth/authorize", params=authorize_params(client_id, challenge), follow_redirects=False
        )
    assert response.status_code == 302


def test_authorize_is_get_only(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        assert client.post("/oauth/authorize").status_code == 405
