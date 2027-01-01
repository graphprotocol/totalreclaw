from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

import pytest
from starlette.testclient import TestClient

from tests.mcp_support import ACCEPT, initialize_body, legacy_headers
from tests.oauth_support import (
    DEV_RESOURCE,
    SEALER,
    FixedRoot,
    build_oauth_app,
    code_form,
    connect_over_http,
    issue_code,
    token_resolver,
    token_service,
)
from tests.support import VAULT_A
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.mcp.auth import MCP_SCOPES, TokenResolver, mcp_resource_url
from totalreclaw_enclave.oauth.credentials import new_access_token, refresh_grant_id
from totalreclaw_enclave.oauth.policy import ACCESS_TOKEN_TTL_S
from totalreclaw_enclave.oauth.resolver import StoreTokenResolver
from totalreclaw_enclave.oauth.tokens import IssuedTokens
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.sealing import EnclaveSealer, SealingNotReady
from totalreclaw_enclave.settings import Settings


def count_lookups(db: Database, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Record every time the resolver uses the database."""
    seen: list[str] = []
    real: Callable[..., Awaitable[Any]] = db.run

    async def spy(fn: Any) -> Any:
        seen.append("run")
        return await real(fn)

    monkeypatch.setattr(db, "run", spy)
    return seen


async def issued(db: Database, clock: FixedClock, **kw: Any) -> IssuedTokens:
    code, verifier = await issue_code(db, clock, **kw)
    return await token_service(db, clock).exchange_code(
        code=code,
        client_id="grok",
        redirect_uri="https://grok.com/connectors/oauth/callback",
        code_verifier=verifier,
        resource=None,
    )


async def test_a_live_access_token_resolves_to_its_vault_grant(db: Database, clock: FixedClock) -> None:
    tokens = await issued(db, clock)
    resolver = token_resolver(db, clock)
    assert isinstance(resolver, TokenResolver)
    grant = await resolver.resolve(tokens.access_token)
    assert grant is not None
    assert (grant.vault_id, grant.client_id, grant.scopes) == (VAULT_A, "grok", frozenset(MCP_SCOPES))
    assert grant.expires_at == clock.now() + ACCESS_TOKEN_TTL_S
    assert grant.grant_id == refresh_grant_id(tokens.refresh_token)


async def test_everything_but_a_live_access_token_is_refused(db: Database, clock: FixedClock) -> None:
    tokens = await issued(db, clock)
    resolver = token_resolver(db, clock)
    assert await resolver.resolve(tokens.refresh_token) is None
    assert await resolver.resolve(new_access_token()) is None
    assert (
        await token_resolver(db, clock, resource="https://other.example/mcp").resolve(tokens.access_token)
        is None
    )
    await token_service(db, clock).revoke(token=tokens.access_token, client_id="grok")
    assert await resolver.resolve(tokens.access_token) is None  # no positive cache: revocation is immediate
    fresh = await issued(db, clock)
    clock.advance(ACCESS_TOKEN_TTL_S)
    assert await token_resolver(db, clock).resolve(fresh.access_token) is None


async def test_malformed_tokens_never_reach_the_database(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    resolver = token_resolver(db, clock)
    lookups = count_lookups(db, monkeypatch)
    for token in ("trat_short", "Zx9Qk2Lm7Np4", "trrt_" + "A" * 65, "", "trat_" + "A" * 44):
        assert await resolver.resolve(token) is None
    assert lookups == []


async def test_a_failed_token_is_not_looked_up_again_until_the_cache_expires(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    resolver = token_resolver(db, clock, negative_cache_ttl_s=300)
    lookups = count_lookups(db, monkeypatch)
    bogus = new_access_token()
    for _ in range(5):
        assert await resolver.resolve(bogus) is None
    assert len(lookups) == 1
    clock.advance(300)
    assert await resolver.resolve(bogus) is None
    assert len(lookups) == 2


async def test_the_negative_cache_is_bounded(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    resolver = token_resolver(db, clock, negative_cache_size=2)
    lookups = count_lookups(db, monkeypatch)
    first, second, third = new_access_token(), new_access_token(), new_access_token()
    for token in (first, second, third):
        await resolver.resolve(token)
    await resolver.resolve(third)  # cached
    await resolver.resolve(first)  # evicted: looked up again
    assert len(lookups) == 4


def test_build_deps_wires_the_store_resolver_for_the_mcp_resource(
    dev_settings: Settings, clock: FixedClock
) -> None:
    deps = build_deps(dev_settings, clock=clock, sealer=SEALER)
    assert isinstance(deps.token_resolver, StoreTokenResolver)
    assert deps.token_resolver._resource == mcp_resource_url(dev_settings) == DEV_RESOURCE


# --- through POST /mcp --------------------------------------------------------------------


def mcp_initialize(client: TestClient, token: str | None) -> int:
    headers = {"Accept": ACCEPT} if token is None else legacy_headers(token, version=None)
    return client.post("/mcp", json=initialize_body(), headers=headers).status_code


def test_an_issued_access_token_opens_mcp_and_revocation_closes_it(
    dev_settings: Settings, clock: FixedClock
) -> None:
    with TestClient(build_oauth_app(dev_settings, clock), base_url=dev_settings.public_url) as client:
        code, verifier = connect_over_http(client)
        tokens = client.post("/oauth/token", data=code_form(code, verifier)).json()
        assert mcp_initialize(client, tokens["access_token"]) == 200
        client.post("/oauth/revoke", data={"token": tokens["refresh_token"], "client_id": "grok"})
        assert mcp_initialize(client, tokens["access_token"]) == 401
        clock.advance(ACCESS_TOKEN_TTL_S)
        assert mcp_initialize(client, tokens["access_token"]) == 401


def test_wrong_tokens_from_one_address_never_lock_out_a_valid_one(
    dev_settings: Settings, clock: FixedClock
) -> None:
    with TestClient(build_oauth_app(dev_settings, clock), base_url=dev_settings.public_url) as client:
        code, verifier = connect_over_http(client)
        good = client.post("/oauth/token", data=code_form(code, verifier)).json()["access_token"]
        assert {mcp_initialize(client, new_access_token()) for _ in range(300)} == {401}
        assert mcp_initialize(client, good) == 200


async def test_without_the_root_the_lookup_raises_and_nothing_is_remembered(
    db: Database, clock: FixedClock
) -> None:
    tokens = await issued(db, clock)
    sealer = EnclaveSealer(FixedRoot())
    rows = SignedRows(sealer, AuditLogger(db, clock))
    resolver = StoreTokenResolver(db, clock, rows, resource=DEV_RESOURCE, grant_max_age_s=3600)
    with pytest.raises(SealingNotReady):
        await resolver.resolve(tokens.access_token)
    await sealer.load()
    assert await resolver.resolve(tokens.access_token) is not None
