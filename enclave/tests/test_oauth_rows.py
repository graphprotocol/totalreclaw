"""Sign-in rows that were changed or added by hand open nothing."""

from __future__ import annotations

import pytest
from starlette.testclient import TestClient

from tests.mcp_support import initialize_body, legacy_headers
from tests.oauth_support import (
    GROK_CB,
    build_oauth_app,
    code_form,
    complete_session,
    connect_over_http,
    connect_sessions,
    events,
    insert_vault,
    issue_code,
    oauth_client,
    pkce_pair,
    refresh_form,
    token_resolver,
    token_service,
)
from tests.support import VAULT_A, VAULT_B
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.credentials import sha256_hex
from totalreclaw_enclave.oauth.policy import ALL_SCOPES
from totalreclaw_enclave.oauth.tokens import IssuedTokens, TokenGrantError
from totalreclaw_enclave.rows import SIGNED_COLUMNS
from totalreclaw_enclave.settings import Settings


async def issued(db: Database, clock: FixedClock) -> IssuedTokens:
    code, verifier = await issue_code(db, clock)
    return await token_service(db, clock).exchange_code(
        code=code, client_id="grok", redirect_uri=GROK_CB, code_verifier=verifier, resource=None
    )


@pytest.mark.parametrize(
    "change",
    [
        "tokens SET expires_at = expires_at + 1",
        "tokens SET scopes = 'memory.read'",
        "tokens SET row_mac = zeroblob(32)",
        "grants SET vault_id = '" + VAULT_B + "'",
        "grants SET client_id = 'dcr_other'",
        "grants SET expires_at = expires_at + 1",
    ],
)
async def test_a_changed_row_opens_nothing_and_is_reported_once(
    db: Database, clock: FixedClock, change: str
) -> None:
    tokens = await issued(db, clock)
    await insert_vault(db, VAULT_B, clock.now())
    await db.execute(f"UPDATE {change}")
    resolver = token_resolver(db, clock)
    assert await resolver.resolve(tokens.access_token) is None
    clock.advance(301)  # after the negative cache
    assert await resolver.resolve(tokens.access_token) is None
    assert (await events(db)).count("db.row.refused") == 1


async def test_removing_a_revocation_by_hand_does_not_help(db: Database, clock: FixedClock) -> None:
    tokens = await issued(db, clock)
    await token_service(db, clock).revoke(token=tokens.refresh_token, client_id="grok")
    await db.execute("UPDATE grants SET ended_at = NULL")
    assert await token_resolver(db, clock).resolve(tokens.access_token) is None
    with pytest.raises(TokenGrantError) as info:
        await token_service(db, clock).refresh(
            refresh_token=tokens.refresh_token, client_id="grok", scopes=None, resource=None
        )
    assert info.value.reason == "unknown_refresh"


async def test_an_added_row_opens_nothing(db: Database, clock: FixedClock) -> None:
    tokens = await issued(db, clock)
    invented = "trat_" + "A" * 43
    names = ", ".join(SIGNED_COLUMNS["tokens"][1:])
    await db.execute(
        f"INSERT INTO tokens (token_hash, {names}, row_mac) SELECT ?, {names}, row_mac FROM tokens"
        " WHERE token_hash = ?",
        (sha256_hex(invented), sha256_hex(tokens.access_token)),
    )
    assert await token_resolver(db, clock).resolve(invented) is None


async def test_a_changed_code_and_a_changed_session_are_unknown(db: Database, clock: FixedClock) -> None:
    code, verifier = await issue_code(db, clock)
    await insert_vault(db, VAULT_B, clock.now())
    await db.execute("UPDATE auth_codes SET vault_id = ?", (VAULT_B,))
    with pytest.raises(TokenGrantError) as info:
        await token_service(db, clock).exchange_code(
            code=code, client_id="grok", redirect_uri=GROK_CB, code_verifier=verifier, resource=None
        )
    assert info.value.reason == "unknown_code"

    sessions = connect_sessions(db, clock)
    created = await sessions.create(
        client=oauth_client(),
        redirect_uri=GROK_CB,
        state=None,
        code_challenge=pkce_pair()[1],
        resource="http://127.0.0.1:8080/mcp",
        scopes=ALL_SCOPES,
    )
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    await db.execute("UPDATE connect_sessions SET vault_id = ? WHERE id = ?", (VAULT_B, created.session_id))
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.reason == "unknown"


def test_without_the_root_mcp_and_the_token_endpoint_answer_503(
    dev_settings: Settings, clock: FixedClock
) -> None:
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app, base_url=dev_settings.public_url) as client:
        code, verifier = connect_over_http(client)
        tokens = client.post("/oauth/token", data=code_form(code, verifier)).json()
        app.state.deps.sealer.close()
        for response in (
            client.post(
                "/mcp", json=initialize_body(), headers=legacy_headers(tokens["access_token"], version=None)
            ),
            client.post("/oauth/token", data=refresh_form(tokens["refresh_token"])),
        ):
            assert response.status_code == 503
            assert "www-authenticate" not in response.headers


async def test_a_token_row_of_another_connection_opens_nothing(db: Database, clock: FixedClock) -> None:
    """The database finds a genuine row for a token that somebody made up."""
    await issued(db, clock)
    columns = ", ".join((*SIGNED_COLUMNS["tokens"][1:], "row_mac"))
    for statement in (
        "ALTER TABLE tokens RENAME TO kept",
        f"CREATE TABLE tokens (token_hash TEXT, {columns})",
        "INSERT INTO tokens SELECT * FROM kept",
    ):
        await db.execute(statement)
    invented = "trat_" + "A" * 43
    await db.execute("UPDATE tokens SET token_hash = ?", (sha256_hex(invented),))
    assert await token_resolver(db, clock).resolve(invented) is None
