from __future__ import annotations

import sqlite3
from urllib.parse import parse_qs, urlsplit

import pytest

from tests.oauth_support import (
    GROK_CB,
    GROK_EXCHANGE,
    ISSUER,
    complete_session,
    connect_sessions,
    oauth_client,
    pkce_pair,
    signed_rows,
)
from tests.support import VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.binding import new_browser_binding
from totalreclaw_enclave.oauth.credentials import AUTH_CODE_RE, SESSION_ID_RE, sha256_hex
from totalreclaw_enclave.oauth.policy import ALL_SCOPES, AUTH_CODE_TTL_S, CONNECT_SESSION_TTL_S
from totalreclaw_enclave.oauth.sessions import AUTH_CODE_RETENTION_S, ConnectSessions, NewSession

RESOURCE = "http://127.0.0.1:8080/mcp"


async def new_session(
    sessions: ConnectSessions, *, redirect_uri: str = GROK_CB, state: str | None = "st-1"
) -> tuple[NewSession, str]:
    _verifier, challenge = pkce_pair()
    created = await sessions.create(
        client=oauth_client(),
        redirect_uri=redirect_uri,
        state=state,
        code_challenge=challenge,
        resource=RESOURCE,
        scopes=ALL_SCOPES,
    )
    return created, challenge


async def session_row(db: Database, session_id: str):
    return await db.fetchone("SELECT * FROM connect_sessions WHERE id = ?", (session_id,))


async def test_create_stores_a_pending_session_with_the_binding_hash(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, challenge = await new_session(sessions)
    assert SESSION_ID_RE.fullmatch(created.session_id)
    assert created.expires_at == clock.now() + CONNECT_SESSION_TTL_S
    assert created.browser_binding not in repr(created)
    row = await session_row(db, created.session_id)
    assert (row["client_id"], row["redirect_uri"], row["state"], row["code_challenge"], row["resource"]) == (
        "grok",
        GROK_CB,
        "st-1",
        challenge,
        RESOURCE,
    )
    assert (row["status"], row["scopes"], row["created_at"]) == (
        "pending",
        "account.read memory.read memory.write",
        clock.now(),
    )
    assert row["browser_binding_hash"] == sha256_hex(created.browser_binding)
    assert row["continue_token_hash"] is None and row["vault_id"] is None


async def test_both_proofs_issue_one_code_bound_to_the_session(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, challenge = await new_session(sessions, redirect_uri=GROK_EXCHANGE)
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.reason == "ok" and result.vault_id == VAULT_A
    assert result.redirect_url is not None
    parts = urlsplit(result.redirect_url)
    assert f"{parts.scheme}://{parts.netloc}{parts.path}" == GROK_EXCHANGE  # trailing slash kept
    query = parse_qs(parts.query)
    [code] = query["code"]
    assert AUTH_CODE_RE.fullmatch(code) and query["state"] == ["st-1"]
    stored = await db.fetchone("SELECT * FROM auth_codes WHERE code_hash = ?", (sha256_hex(code),))
    assert stored is not None
    assert (stored["vault_id"], stored["client_id"], stored["redirect_uri"], stored["code_challenge"]) == (
        VAULT_A,
        "grok",
        GROK_EXCHANGE,
        challenge,
    )
    assert (stored["resource"], stored["used"], stored["expires_at"]) == (
        RESOURCE,
        0,
        clock.now() + AUTH_CODE_TTL_S,
    )
    row = await session_row(db, created.session_id)
    assert row["status"] == "code_issued" and row["continue_token_hash"] is None
    again = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert again.reason == "not_completed" and again.redirect_url is None  # the token is single use


async def test_no_state_means_no_state_parameter(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, _ = await new_session(sessions, state=None)
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.redirect_url is not None
    query = parse_qs(urlsplit(result.redirect_url).query)
    assert set(query) == {"code", "iss"} and query["iss"] == [ISSUER]


@pytest.mark.parametrize(
    "who", ["victim_token_only", "attacker_cookie_only", "wrong_cookie", "malformed_token"]
)
async def test_a_forwarded_link_is_refused_and_burns_the_session(
    db: Database, clock: FixedClock, who: str
) -> None:
    sessions = connect_sessions(db, clock)
    created, _ = await new_session(sessions)
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    proofs = {
        "victim_token_only": (None, token),
        "attacker_cookie_only": (created.browser_binding, None),
        "wrong_cookie": (new_browser_binding()[0], token),
        "malformed_token": (created.browser_binding, token + "x"),
    }[who]
    refused = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=proofs[0], continue_token=proofs[1]
    )
    assert refused.reason == "proof_mismatch" and refused.redirect_url is None
    row = await session_row(db, created.session_id)
    assert row["status"] == "refused" and row["continue_token_hash"] is None
    assert (await db.fetchone("SELECT count(*) FROM auth_codes"))[0] == 0
    late = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert late.reason == "not_completed"


async def test_pending_session_is_not_redeemable_and_not_burned(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, _ = await new_session(sessions)
    early = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=None
    )
    assert early.reason == "not_completed"
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.reason == "ok"


async def test_expired_and_unknown_sessions(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, _ = await new_session(sessions)
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    clock.advance(CONNECT_SESSION_TTL_S)
    expired = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert expired.reason == "expired"
    for session_id in ("A" * 22, "not a session id", ""):
        unknown = await sessions.redeem_continue(
            session_id=session_id, browser_binding=None, continue_token=None
        )
        assert unknown.reason == "unknown"


async def test_unpairing_the_vault_voids_a_completed_session(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    created, _ = await new_session(sessions)
    token = await complete_session(db, clock, created.session_id, VAULT_A)
    await db.execute("DELETE FROM vaults WHERE vault_id = ?", (VAULT_A,))  # deletes its sessions too
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.reason == "unknown"


async def test_sweep_deletes_expired_sessions_and_old_codes(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock)
    done, _ = await new_session(sessions)
    token = await complete_session(db, clock, done.session_id, VAULT_A)
    await sessions.redeem_continue(
        session_id=done.session_id, browser_binding=done.browser_binding, continue_token=token
    )
    clock.advance(CONNECT_SESSION_TTL_S - 1)
    live, _ = await new_session(sessions)
    assert await sessions.sweep() == 0
    clock.advance(1)
    assert await sessions.sweep() == 1  # the first session; its code is kept for replay detection
    assert await session_row(db, live.session_id) is not None
    clock.advance(AUTH_CODE_RETENTION_S)
    assert await sessions.sweep() == 2  # the code, and the second session (expired by now)
    assert (await db.fetchone("SELECT count(*) FROM auth_codes"))[0] == 0


async def test_full_sign_ins_drop_the_oldest_open_one(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock, max_open=3)
    made = []
    for _ in range(5):
        clock.advance(1)
        created = await sessions.create(
            client=oauth_client(),
            redirect_uri=GROK_CB,
            state=None,
            code_challenge="A" * 43,
            resource="http://127.0.0.1:8080/mcp",
            scopes=ALL_SCOPES,
        )
        made.append(created.session_id)
    left = {row["id"] for row in await db.fetchall("SELECT id FROM connect_sessions")}
    assert left == set(made[-3:])


async def test_an_open_connect_page_outlives_sessions_nobody_opened(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock, max_open=3)
    opened, _ = await new_session(sessions)

    def open_page(conn: sqlite3.Connection) -> None:
        rows = signed_rows(db, clock)
        row = rows.read_one(conn, "connect_sessions", opened.session_id)
        assert row is not None
        rows.update(conn, "connect_sessions", row, eph_pub=b"k" * 32)

    await db.run(open_page)
    for _ in range(9):
        clock.advance(1)
        await new_session(sessions)
    assert await session_row(db, opened.session_id) is not None


async def test_expired_sign_ins_do_not_push_out_open_ones(db: Database, clock: FixedClock) -> None:
    sessions = connect_sessions(db, clock, max_open=3)
    for _ in range(2):
        await new_session(sessions)
    clock.advance(CONNECT_SESSION_TTL_S)
    live = [(await new_session(sessions))[0] for _ in range(3)]
    for session in live:
        assert await session_row(db, session.session_id) is not None
