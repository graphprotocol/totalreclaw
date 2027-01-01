"""No credential or plaintext from OAuth traffic reaches a log line or an audit row, even at DEBUG.

The flow below carries the tests.support sentinels (in ``state``, a client
name, a client id, a bearer token) through every OAuth path this leaf owns, and
collects every secret it creates (codes, tokens, the browser-binding cookie,
the continue token, the PKCE verifier, the session id). The captured log
output and the ``audit_log`` table must contain none of them.
"""

from __future__ import annotations

import io
from urllib.parse import parse_qs, urlsplit

from starlette.testclient import TestClient

from tests.mcp_support import initialize_body, legacy_headers
from tests.oauth_support import (
    authorize_params,
    binding_cookie_value,
    build_oauth_app,
    code_form,
    complete_session,
    connect_link_parts,
    connect_sessions,
    pkce_pair,
    refresh_form,
    registration,
)
from tests.support import FAKE_TOKEN, SENTINELS, VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.settings import Settings


def test_oauth_traffic_leaves_no_secrets_in_logs_or_audit(
    dev_settings: Settings, clock: FixedClock, restore_logging: None
) -> None:
    stream = io.StringIO()
    configure_logging("DEBUG", stream=stream)
    secrets: list[str] = []
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app, base_url=dev_settings.public_url) as client:
        client.post("/oauth/register", json=registration(client_name="penicillin locker"))
        client.post("/oauth/register", json=registration(redirect_uris=["https://evil.example/locker"]))
        verifier, challenge = pkce_pair()
        secrets.append(verifier)
        locker_client = "https://client.example/penicillin-locker.json"
        client.get(
            "/oauth/authorize", params=authorize_params(locker_client, challenge), follow_redirects=False
        )
        client.get(
            "/oauth/authorize",
            params=authorize_params(
                "grok", challenge, resource="https://locker.example/mcp", state="penicillin"
            ),
            follow_redirects=False,
        )
        response = client.get(
            "/oauth/authorize",
            params=authorize_params("grok", challenge, state="penicillin-locker"),
            follow_redirects=False,
        )
        _base, session_id, _host = connect_link_parts(response.headers["location"])
        cookie = binding_cookie_value(response.headers["set-cookie"])
        deps = app.state.deps
        assert client.portal is not None
        continue_token = client.portal.call(complete_session, deps.db, clock, session_id, VAULT_A)
        sessions = connect_sessions(deps.db, deps.clock)
        result = client.portal.call(
            lambda: sessions.redeem_continue(
                session_id=session_id, browser_binding=cookie, continue_token=continue_token
            )
        )
        code = parse_qs(urlsplit(result.redirect_url).query)["code"][0]
        secrets += [session_id, cookie, continue_token, code]
        tokens = client.post("/oauth/token", data=code_form(code, verifier)).json()
        client.post("/oauth/token", data=code_form(code, verifier))  # replay → family revoked
        client.post("/oauth/token", data=code_form(code, "locker" * 8))
        client.post("/oauth/token", data=refresh_form(tokens["refresh_token"]))
        client.post("/oauth/token", data=refresh_form("trrt_" + "penicillin" * 7))
        client.post("/oauth/revoke", data={"token": tokens["access_token"], "client_id": "grok"})
        client.post("/oauth/revoke", data={"token": "penicillin-locker", "client_id": "locker"})
        client.post(
            "/mcp", json=initialize_body(), headers=legacy_headers(tokens["access_token"], version=None)
        )
        client.post("/mcp", json=initialize_body(), headers=legacy_headers(FAKE_TOKEN, version=None))
        secrets += [tokens["access_token"], tokens["refresh_token"]]
        audit_rows = client.portal.call(deps.db.fetchall, "SELECT event, vault_hash, details FROM audit_log")

    output = stream.getvalue()
    assert "oauth.token.issued" in output and "oauth.authorize.session_created" in output
    audit_text = "\n".join(f"{r['event']} {r['vault_hash']} {r['details']}" for r in audit_rows)
    assert "oauth.grant.ended" in audit_text
    for text in (output, audit_text):
        assert not any(s in text for s in SENTINELS)
        assert not any(secret in text for secret in secrets)
        assert VAULT_A not in text
