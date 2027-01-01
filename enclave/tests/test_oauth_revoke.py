from __future__ import annotations

import json

import pytest
from starlette.testclient import TestClient

from tests.oauth_support import build_oauth_app, code_form, connect_over_http, refresh_form
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.oauth.credentials import new_access_token
from totalreclaw_enclave.settings import Settings


def issue(client: TestClient) -> dict[str, str]:
    code, verifier = connect_over_http(client)
    return client.post("/oauth/token", data=code_form(code, verifier)).json()


def ended_audit(client: TestClient) -> list[dict]:
    deps = client.app.state.deps  # type: ignore[attr-defined]
    assert client.portal is not None
    rows = client.portal.call(
        deps.db.fetchall, "SELECT details FROM audit_log WHERE event = 'oauth.grant.ended' ORDER BY rowid"
    )
    return [json.loads(r["details"]) for r in rows]


def test_revoking_a_refresh_token_ends_the_grant(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        tokens = issue(client)
        response = client.post(
            "/oauth/revoke",
            data={"token": tokens["refresh_token"], "token_type_hint": "refresh_token", "client_id": "grok"},
        )
        assert response.status_code == 200 and response.content == b""
        assert response.headers["referrer-policy"] == "no-referrer"
        assert client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])).json()["error"] == (
            "invalid_grant"
        )
        assert ended_audit(client) == [{"reason": "revoked_by_host"}, {"reason": "refresh_reuse"}]


def test_revoking_an_access_token_keeps_the_refresh_token(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        tokens = issue(client)
        response = client.post(
            "/oauth/revoke",
            data={"token": tokens["access_token"], "token_type_hint": "refresh_token", "client_id": "grok"},
        )
        assert response.status_code == 200
        assert client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])).status_code == 200
        assert ended_audit(client) == []


@pytest.mark.parametrize(
    "form",
    [
        {"token": new_access_token(), "client_id": "grok"},
        {"token": "not-a-token", "client_id": "grok"},
    ],
)
def test_unknown_tokens_answer_200_and_change_nothing(
    dev_settings: Settings, clock: FixedClock, form: dict[str, str]
) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        assert client.post("/oauth/revoke", data=form).status_code == 200
        assert ended_audit(client) == []


def test_another_clients_token_is_not_revoked(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        tokens = issue(client)
        response = client.post(
            "/oauth/revoke", data={"token": tokens["refresh_token"], "client_id": "dcr_other"}
        )
        assert response.status_code == 200
        assert client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])).status_code == 200


@pytest.mark.parametrize("form", [{"client_id": "grok"}, {"token": "trat_x"}, {}])
def test_token_and_client_id_are_required(
    dev_settings: Settings, clock: FixedClock, form: dict[str, str]
) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        response = client.post("/oauth/revoke", data=form)
    assert response.status_code == 400 and response.json()["error"] == "invalid_request"


def test_client_credentials_are_refused(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        response = client.post("/oauth/revoke", data={"token": "t", "client_id": "grok"}, auth=("grok", "s"))
    assert response.status_code == 401 and response.json()["error"] == "invalid_client"
