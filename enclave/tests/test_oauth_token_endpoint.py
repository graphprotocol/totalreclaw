from __future__ import annotations

import json

import pytest
from starlette.testclient import TestClient

from tests.oauth_support import (
    DEV_RESOURCE,
    SEALER,
    build_oauth_app,
    code_form,
    connect_over_http,
    refresh_form,
)
from tests.support import VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.oauth.credentials import ACCESS_TOKEN_RE, REFRESH_TOKEN_RE
from totalreclaw_enclave.oauth.policy import MAX_REFRESHES_PER_HOUR, REFRESH_REPEAT_S
from totalreclaw_enclave.settings import Settings


def audit_rows(client: TestClient, event: str) -> list[tuple[str | None, dict]]:
    deps = client.app.state.deps  # type: ignore[attr-defined]
    assert client.portal is not None
    rows = client.portal.call(
        deps.db.fetchall, "SELECT vault_hash, details FROM audit_log WHERE event = ? ORDER BY rowid", (event,)
    )
    return [(r["vault_hash"], json.loads(r["details"])) for r in rows]


def test_code_exchange_returns_bearer_tokens(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        response = client.post("/oauth/token", data=code_form(code, verifier))
        assert response.status_code == 200
        body = response.json()
        assert set(body) == {"access_token", "token_type", "expires_in", "refresh_token", "scope"}
        assert ACCESS_TOKEN_RE.fullmatch(body["access_token"]) and REFRESH_TOKEN_RE.fullmatch(
            body["refresh_token"]
        )
        assert (body["token_type"], body["expires_in"]) == ("Bearer", 3600)
        assert body["scope"] == "account.read memory.read memory.write"
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["pragma"] == "no-cache"
        assert audit_rows(client, "oauth.grant.started") == [(SEALER.vault_hash(VAULT_A), {})]


def test_resource_may_be_omitted(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        assert client.post("/oauth/token", data=code_form(code, verifier, resource=None)).status_code == 200


@pytest.mark.parametrize("missing", ["code", "redirect_uri", "code_verifier", "client_id"])
def test_required_parameters(dev_settings: Settings, clock: FixedClock, missing: str) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        response = client.post("/oauth/token", data=code_form(code, verifier, **{missing: None}))
    assert response.status_code == 400 and response.json()["error"] == "invalid_request"


@pytest.mark.parametrize("grant_type", [None, "client_credentials", "password", "implicit"])
def test_unsupported_grant_types(dev_settings: Settings, clock: FixedClock, grant_type: str | None) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        response = client.post("/oauth/token", data=code_form("c", "v", grant_type=grant_type))
    assert response.status_code == 400 and response.json()["error"] == "unsupported_grant_type"


def test_malformed_bodies(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        form = code_form(code, verifier)
        as_json = client.post("/oauth/token", json=form)
        repeated = client.post(
            "/oauth/token",
            content="&".join(f"{k}={v}" for k, v in form.items()) + "&client_id=grok",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        assert as_json.status_code == repeated.status_code == 400
        assert as_json.json()["error"] == repeated.json()["error"] == "invalid_request"
        # The code was never presented, so it still works.
        assert client.post("/oauth/token", data=form).status_code == 200


def test_client_credentials_are_refused(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        basic = client.post("/oauth/token", data=code_form(code, verifier), auth=("grok", "secret"))
        secret = client.post("/oauth/token", data=code_form(code, verifier, client_secret="secret"))
        empty_secret = client.post("/oauth/token", data=code_form(code, verifier, client_secret=""))
    assert basic.status_code == secret.status_code == 401
    assert basic.json()["error"] == secret.json()["error"] == "invalid_client"
    assert empty_secret.status_code == 200


def test_resource_binding(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        response = client.post("/oauth/token", data=code_form(code, verifier, resource=DEV_RESOURCE + "/"))
    assert response.status_code == 400 and response.json()["error"] == "invalid_target"


def test_code_replay_is_refused_and_ends_the_connection(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        first = client.post("/oauth/token", data=code_form(code, verifier)).json()
        replay = client.post("/oauth/token", data=code_form(code, verifier))
        assert replay.status_code == 400 and replay.json()["error"] == "invalid_grant"
        assert audit_rows(client, "oauth.grant.ended") == [
            (SEALER.vault_hash(VAULT_A), {"reason": "code_replay"})
        ]
        refused = client.post("/oauth/token", data=refresh_form(first["refresh_token"]))
        assert refused.json()["error"] == "invalid_grant"


def test_wrong_pkce_verifier_is_invalid_grant(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, _verifier = connect_over_http(client)
        response = client.post("/oauth/token", data=code_form(code, "w" * 64))
    assert response.status_code == 400 and response.json()["error"] == "invalid_grant"


def test_refresh_rotation_over_http(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        first = client.post("/oauth/token", data=code_form(code, verifier)).json()
        second = client.post("/oauth/token", data=refresh_form(first["refresh_token"], resource=DEV_RESOURCE))
        assert second.status_code == 200
        body = second.json()
        assert body["refresh_token"] != first["refresh_token"]
        narrowed = client.post("/oauth/token", data=refresh_form(body["refresh_token"], scope="memory.read"))
        assert narrowed.json()["scope"] == "memory.read"
        widened = client.post(
            "/oauth/token", data=refresh_form(narrowed.json()["refresh_token"], scope="memory.write")
        )
        assert widened.json()["error"] == "invalid_scope"
        unknown_scope = client.post("/oauth/token", data=refresh_form(body["refresh_token"], scope="admin"))
        assert unknown_scope.json()["error"] == "invalid_scope"
        assert len(audit_rows(client, "oauth.refresh.ok")) == 2


def test_refresh_reuse_ends_the_connection_over_http(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        first = client.post("/oauth/token", data=code_form(code, verifier)).json()
        second = client.post("/oauth/token", data=refresh_form(first["refresh_token"])).json()
        clock.advance(REFRESH_REPEAT_S + 1)
        reuse = client.post("/oauth/token", data=refresh_form(first["refresh_token"]))
        assert reuse.status_code == 400 and reuse.json()["error"] == "invalid_grant"
        assert client.post("/oauth/token", data=refresh_form(second["refresh_token"])).json()["error"] == (
            "invalid_grant"
        )
        ended = (SEALER.vault_hash(VAULT_A), {"reason": "refresh_reuse"})
        assert audit_rows(client, "oauth.grant.ended") == [ended]


def test_token_endpoint_is_post_only(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        assert client.get("/oauth/token").status_code == 405


def test_offline_access_alone_keeps_narrowed_scopes(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client, scope="memory.read")
        first = client.post("/oauth/token", data=code_form(code, verifier)).json()
        again = client.post("/oauth/token", data=refresh_form(first["refresh_token"], scope="offline_access"))
        assert again.status_code == 200 and again.json()["scope"] == "memory.read"


def test_too_many_refreshes_get_429_and_a_time_to_wait(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        code, verifier = connect_over_http(client)
        token = client.post("/oauth/token", data=code_form(code, verifier)).json()["refresh_token"]
        for _ in range(MAX_REFRESHES_PER_HOUR):
            token = client.post("/oauth/token", data=refresh_form(token)).json()["refresh_token"]
        refused = client.post("/oauth/token", data=refresh_form(token))
        assert refused.status_code == 429 and refused.headers["retry-after"] == "3600"
        clock.advance(3600)
        assert client.post("/oauth/token", data=refresh_form(token)).status_code == 200
