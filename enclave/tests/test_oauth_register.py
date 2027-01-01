from __future__ import annotations

import io
import json

import pytest
from starlette.testclient import TestClient

from tests.oauth_support import GROK_CB, app_deps, build_oauth_app, registration, registry
from tests.support import SENTINELS
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.oauth.http import MAX_JSON_BYTES
from totalreclaw_enclave.oauth.policy import GROK_REDIRECT_URIS
from totalreclaw_enclave.settings import Settings


def test_registration_succeeds_with_201_and_no_secret(dev_settings: Settings, clock: FixedClock) -> None:
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app) as client:
        response = client.post("/oauth/register", json=registration(client_name="Grok"))
    assert response.status_code == 201
    body = response.json()
    assert body["redirect_uris"] == [GROK_CB]
    assert body["token_endpoint_auth_method"] == "none"
    assert body["grant_types"] == ["authorization_code", "refresh_token"]
    assert "client_secret" not in body
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["referrer-policy"] == "no-referrer"


async def test_registered_client_is_stored_and_not_audited(dev_settings: Settings, clock: FixedClock) -> None:
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app) as client:
        client_id = client.post("/oauth/register", json=registration()).json()["client_id"]
    deps = app_deps(app)
    await deps.db.open(now=clock.now())
    try:
        client = await registry(deps.db, clock).get(client_id)
        assert client is not None and client.kind == "dcr"
        # Anybody can register, so it must not fill the audit log.
        assert await deps.db.fetchall("SELECT event FROM audit_log WHERE event LIKE 'oauth.%'") == []
        grok = await registry(deps.db, clock).get("grok")
        assert grok is not None and grok.redirect_uris == GROK_REDIRECT_URIS  # seeded by the lifespan
    finally:
        await deps.db.close()


@pytest.mark.parametrize(
    "content, content_type, status, error",
    [
        (b'{"redirect_uris": []}', "text/plain", 400, "invalid_client_metadata"),
        (b"{", "application/json", 400, "invalid_client_metadata"),
        (b"[" * 16_000, "application/json", 400, "invalid_client_metadata"),
        (b"[]", "application/json", 400, "invalid_client_metadata"),
        (
            b'{"application_type": "web", "application_type": "web"}',
            "application/json",
            400,
            "invalid_client_metadata",
        ),
        (
            json.dumps(
                registration(redirect_uris=["https://grok.com/connectors-oauth-exchange-code"])
            ).encode(),
            "application/json",
            400,
            "invalid_redirect_uri",
        ),
        (
            json.dumps(registration(application_type="desktop")).encode(),
            "application/json",
            400,
            "invalid_client_metadata",
        ),
        (b" " * (MAX_JSON_BYTES + 1), "application/json", 413, "invalid_client_metadata"),
    ],
)
def test_invalid_registrations_are_refused(
    dev_settings: Settings, clock: FixedClock, content: bytes, content_type: str, status: int, error: str
) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        response = client.post("/oauth/register", content=content, headers={"Content-Type": content_type})
    assert response.status_code == status
    assert response.json()["error"] == error
    assert response.headers["referrer-policy"] == "no-referrer"


def test_registration_is_post_only(dev_settings: Settings, clock: FixedClock) -> None:
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        assert client.get("/oauth/register").status_code == 405


def test_registration_traffic_leaves_no_plaintext_in_logs(
    dev_settings: Settings, clock: FixedClock, restore_logging: None
) -> None:
    stream = io.StringIO()
    configure_logging("DEBUG", stream=stream)
    with TestClient(build_oauth_app(dev_settings, clock)) as client:
        client.post("/oauth/register", json=registration(client_name="penicillin locker"))
        client.post("/oauth/register", json=registration(redirect_uris=["https://evil.example/locker"]))
        client.post("/oauth/register", content=b'{"locker": ', headers={"Content-Type": "application/json"})
    output = stream.getvalue()
    assert "oauth.register.ok" in output and "oauth.register.rejected" in output
    assert not any(s in output for s in SENTINELS)
