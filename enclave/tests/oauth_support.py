"""Shared helpers for the OAuth tests (import as ``tests.oauth_support``).

``SEALER`` has the same root as the apps of ``build_oauth_app``. Client ids, URLs and vaults here are
invented for the tests.
"""

from __future__ import annotations

import asyncio
import secrets
import sqlite3
from functools import partial
from typing import Any
from urllib.parse import parse_qs, urlsplit

from starlette.applications import Starlette
from starlette.testclient import TestClient

from tests.support import VAULT_A
from totalreclaw_enclave.attestation import Quote
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import FixedClock, SystemClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.deps import Deps
from totalreclaw_enclave.oauth.clients import ClientRegistry, OAuthClient
from totalreclaw_enclave.oauth.credentials import pkce_s256_challenge
from totalreclaw_enclave.oauth.policy import ALL_SCOPES, GROK_REDIRECT_URIS
from totalreclaw_enclave.oauth.resolver import StoreTokenResolver
from totalreclaw_enclave.oauth.sessions import ConnectSessions
from totalreclaw_enclave.oauth.tokens import TokenService
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.sealing import EnclaveSealer
from totalreclaw_enclave.service import service_app
from totalreclaw_enclave.settings import Settings

GROK_CB, GROK_EXCHANGE = GROK_REDIRECT_URIS
ISSUER = "http://127.0.0.1:8080"
DEV_RESOURCE = f"{ISSUER}/mcp"
MAX_AGE_S = 365 * 86400


class FixedRoot:
    """A test root that, unlike the public dev root, is accepted in every environment."""

    kind = "ckd"

    async def get_root(self) -> bytearray:
        return bytearray(range(32))


class FixedAttestor:
    """Repeats the report data, and is accepted in every environment."""

    kind = "tdx"

    async def quote(self, report_data: bytes) -> Quote:
        return Quote(b"test" + report_data, "[]")

    async def collateral(self) -> dict[str, str]:
        return {"tcb_info": "{}"}


SEALER = EnclaveSealer(FixedRoot())
asyncio.run(SEALER.load())


def signed_rows(db: Database, clock: FixedClock, **kw: Any) -> SignedRows:
    return SignedRows(SEALER, AuditLogger(db, clock), **kw)


def registry(db: Database, clock: FixedClock, **kw: Any) -> ClientRegistry:
    return ClientRegistry(db, clock, **kw)


def connect_sessions(db: Database, clock: FixedClock, **kw: Any) -> ConnectSessions:
    kw.setdefault("issuer", ISSUER)
    return ConnectSessions(db, clock, signed_rows(db, clock), AuditLogger(db, clock), **kw)


def token_service(db: Database, clock: FixedClock, **kw: Any) -> TokenService:
    kw.setdefault("grant_max_age_s", MAX_AGE_S)
    return TokenService(db, clock, signed_rows(db, clock), SEALER, AuditLogger(db, clock), **kw)


def token_resolver(
    db: Database, clock: FixedClock, *, resource: str = DEV_RESOURCE, **kw: Any
) -> StoreTokenResolver:
    kw.setdefault("grant_max_age_s", MAX_AGE_S)
    return StoreTokenResolver(db, clock, signed_rows(db, clock), resource=resource, **kw)


def oauth_client(client_id: str = "grok") -> OAuthClient:
    return OAuthClient(client_id, "preregistered", GROK_REDIRECT_URIS, ALL_SCOPES)


async def events(db: Database) -> list[str]:
    return [row["event"] for row in await db.fetchall("SELECT event FROM audit_log ORDER BY rowid")]


def registration(**overrides: Any) -> dict[str, Any]:
    """A DCR request body; an override of ``None`` removes the field."""
    body: dict[str, Any] = {"redirect_uris": [GROK_CB], "application_type": "web"}
    body.update(overrides)
    return {k: v for k, v in body.items() if v is not None}


def build_oauth_app(settings: Settings, clock: FixedClock) -> Starlette:
    """The complete service over the test root."""
    return service_app(settings, FixedRoot(), FixedAttestor(), clock=clock)


def app_deps(app: Starlette) -> Deps:
    return app.state.deps


def pkce_pair() -> tuple[str, str]:
    """``(code_verifier, S256 code_challenge)``."""
    verifier = secrets.token_urlsafe(48)
    return verifier, pkce_s256_challenge(verifier)


async def insert_vault(db: Database, vault_id: str, now: int) -> None:
    def tx(conn: sqlite3.Connection) -> None:
        if conn.execute("SELECT 1 FROM vaults WHERE vault_id = ?", (vault_id,)).fetchone() is None:
            row = {"vault_id": vault_id, "sealed_bundle": b"x", "signing_kind": "owner-eoa"}
            SignedRows(SEALER, AuditLogger(db, SystemClock())).insert(
                conn, "vaults", {**row, "created_at": now, "last_seen_at": now}
            )

    await db.run(tx)


async def complete_session(db: Database, clock: FixedClock, session_id: str, vault_id: str) -> str:
    """What the connect flow does once the user has unlocked the vault; returns the continue token."""
    await insert_vault(db, vault_id, clock.now())
    sessions = connect_sessions(db, clock)

    def tx(conn: sqlite3.Connection) -> str | None:
        return sessions.complete(conn, session_id, vault_id)

    token = await db.run(tx)
    assert token is not None
    return token


def authorize_params(client_id: str, challenge: str, /, **overrides: str | None) -> dict[str, str]:
    """``/oauth/authorize`` query parameters; an override of ``None`` removes the parameter."""
    params: dict[str, str | None] = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": GROK_CB,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": "st-1",
        "scope": "memory.read memory.write account.read",
    }
    params.update(overrides)
    return {k: v for k, v in params.items() if v is not None}


def connect_link_parts(location: str) -> tuple[str, str, str]:
    """``<spa>/connect#cs=<id>&host=<host>`` → ``(spa + path, cs, host)``."""
    base, _, fragment = location.partition("#")
    fields = dict(part.split("=", 1) for part in fragment.split("&"))
    assert set(fields) == {"cs", "host"}
    return base, fields["cs"], fields["host"]


def binding_cookie_value(set_cookie: str) -> str:
    name, _, rest = set_cookie.partition("=")
    assert name == "__Host-tr-connect"
    return rest.split(";", 1)[0]


async def issue_code(
    db: Database,
    clock: FixedClock,
    *,
    vault_id: str = VAULT_A,
    client_id: str = "grok",
    redirect_uri: str = GROK_CB,
    scopes: frozenset[str] = ALL_SCOPES,
    resource: str = DEV_RESOURCE,
) -> tuple[str, str]:
    """Run authorize → (simulated) complete → continue at the store level; returns ``(code, verifier)``."""
    verifier, challenge = pkce_pair()
    sessions = connect_sessions(db, clock)
    created = await sessions.create(
        client=oauth_client(client_id),
        redirect_uri=redirect_uri,
        state="st-1",
        code_challenge=challenge,
        resource=resource,
        scopes=scopes,
    )
    token = await complete_session(db, clock, created.session_id, vault_id)
    result = await sessions.redeem_continue(
        session_id=created.session_id, browser_binding=created.browser_binding, continue_token=token
    )
    assert result.redirect_url is not None
    return parse_qs(urlsplit(result.redirect_url).query)["code"][0], verifier


def connect_over_http(
    client: TestClient,
    *,
    client_id: str = "grok",
    redirect_uri: str = GROK_CB,
    scope: str | None = None,
    vault_id: str = VAULT_A,
) -> tuple[str, str]:
    """``/oauth/authorize`` over HTTP, then the connect flow's two steps (stand-ins); returns ``(code, verifier)``."""
    verifier, challenge = pkce_pair()
    overrides = {"redirect_uri": redirect_uri} | ({"scope": scope} if scope is not None else {})
    response = client.get(
        "/oauth/authorize", params=authorize_params(client_id, challenge, **overrides), follow_redirects=False
    )
    assert response.status_code == 302, response.text
    _base, session_id, _host = connect_link_parts(response.headers["location"])
    cookie = binding_cookie_value(response.headers["set-cookie"])
    deps: Deps = client.app.state.deps  # type: ignore[attr-defined]
    assert client.portal is not None
    continue_token = client.portal.call(complete_session, deps.db, deps.clock, session_id, vault_id)
    redeem = partial(
        connect_sessions(deps.db, deps.clock).redeem_continue,
        session_id=session_id,
        browser_binding=cookie,
        continue_token=continue_token,
    )
    result = client.portal.call(redeem)
    assert result.redirect_url is not None
    return parse_qs(urlsplit(result.redirect_url).query)["code"][0], verifier


def code_form(code: str, verifier: str, /, **overrides: str | None) -> dict[str, str]:
    form: dict[str, str | None] = {
        "grant_type": "authorization_code",
        "code": code,
        "redirect_uri": GROK_CB,
        "code_verifier": verifier,
        "client_id": "grok",
        "resource": DEV_RESOURCE,
    }
    form.update(overrides)
    return {k: v for k, v in form.items() if v is not None}


def refresh_form(refresh_token: str, /, **overrides: str | None) -> dict[str, str]:
    form: dict[str, str | None] = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "client_id": "grok",
    }
    form.update(overrides)
    return {k: v for k, v in form.items() if v is not None}
