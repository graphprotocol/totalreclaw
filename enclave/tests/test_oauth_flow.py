"""End to end on the default app: register → authorize → (connect flow stand-ins) → token → /mcp → refresh → reuse."""

from __future__ import annotations

import time

import pytest
from starlette.testclient import TestClient

from tests.mcp_support import ACCEPT, initialize_body, legacy_body, legacy_headers
from tests.oauth_support import (
    GROK_EXCHANGE,
    SEALER,
    build_oauth_app,
    code_form,
    connect_over_http,
    oauth_client,
    pkce_pair,
    refresh_form,
    registration,
)
from tests.support import VAULT_B
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.oauth.policy import CONNECT_SESSION_TTL_S, REFRESH_REPEAT_S
from totalreclaw_enclave.oauth.routes import OAuthServer, build_oauth_server, sweep_once
from totalreclaw_enclave.settings import Settings


def mcp_status(client: TestClient, token: str) -> int:
    return client.post(
        "/mcp", json=initialize_body(), headers=legacy_headers(token, version=None)
    ).status_code


def test_a_grok_style_connection_end_to_end(dev_settings: Settings, clock: FixedClock) -> None:
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app, base_url=dev_settings.public_url) as client:
        client_id = client.post(
            "/oauth/register",
            json=registration(redirect_uris=[GROK_EXCHANGE], token_endpoint_auth_method="none"),
        ).json()["client_id"]
        code, verifier = connect_over_http(
            client, client_id=client_id, redirect_uri=GROK_EXCHANGE, vault_id=VAULT_B
        )
        first = client.post(
            "/oauth/token", data=code_form(code, verifier, client_id=client_id, redirect_uri=GROK_EXCHANGE)
        ).json()
        assert mcp_status(client, first["access_token"]) == 200
        listed = client.post(
            "/mcp", json=legacy_body("tools/list"), headers=legacy_headers(first["access_token"])
        )
        assert listed.status_code == 200
        assert "totalreclaw_recall" in [tool["name"] for tool in listed.json()["result"]["tools"]]

        second = client.post(
            "/oauth/token", data=refresh_form(first["refresh_token"], client_id=client_id)
        ).json()
        assert mcp_status(client, second["access_token"]) == 200

        # The first refresh token is presented again after the repeat window: the connection ends.
        clock.advance(REFRESH_REPEAT_S + 1)
        reuse = client.post("/oauth/token", data=refresh_form(first["refresh_token"], client_id=client_id))
        assert reuse.json()["error"] == "invalid_grant"
        assert mcp_status(client, second["access_token"]) == 401
        assert mcp_status(client, first["access_token"]) == 401

        # Connecting again works.
        code, verifier = connect_over_http(
            client, client_id=client_id, redirect_uri=GROK_EXCHANGE, vault_id=VAULT_B
        )
        again = client.post(
            "/oauth/token", data=code_form(code, verifier, client_id=client_id, redirect_uri=GROK_EXCHANGE)
        ).json()
        assert mcp_status(client, again["access_token"]) == 200


async def test_sweep_once_covers_clients_sessions_and_tokens(
    dev_settings: Settings, clock: FixedClock
) -> None:
    deps = build_deps(dev_settings, clock=clock, sealer=SEALER)
    await deps.db.open(now=clock.now())
    try:
        server: OAuthServer = build_oauth_server(deps)
        _verifier, challenge = pkce_pair()
        await server.sessions.create(
            client=oauth_client(),
            redirect_uri="https://grok.com/connectors/oauth/callback",
            state=None,
            code_challenge=challenge,
            resource=dev_settings.public_url + "/mcp",
            scopes=frozenset({"memory.read"}),
        )
        assert await sweep_once(server) == {"clients": 0, "sessions": 0, "grants": 0, "vaults": 0, "audit": 0}
        clock.advance(CONNECT_SESSION_TTL_S)
        assert await sweep_once(server) == {"clients": 0, "sessions": 1, "grants": 0, "vaults": 0, "audit": 0}
    finally:
        await deps.db.close()


def test_the_lifespan_sweeps_periodically_and_stops_cleanly(
    dev_settings: Settings, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("totalreclaw_enclave.oauth.routes.SWEEP_INTERVAL_S", 0.01)
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app, base_url=dev_settings.public_url) as client:
        _verifier, challenge = pkce_pair()
        response = client.get(
            "/oauth/authorize",
            params={
                "response_type": "code",
                "client_id": "grok",
                "redirect_uri": "https://grok.com/connectors/oauth/callback",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            },
            follow_redirects=False,
        )
        assert response.status_code == 302
        clock.advance(CONNECT_SESSION_TTL_S)
        deps = app.state.deps
        assert client.portal is not None
        for _ in range(200):
            left = client.portal.call(deps.db.fetchone, "SELECT count(*) FROM connect_sessions")[0]
            if left == 0:
                break
            time.sleep(0.01)
        assert left == 0
        assert client.post("/mcp", json=initialize_body(), headers={"Accept": ACCEPT}).status_code == 401
