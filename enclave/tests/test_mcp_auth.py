"""Bearer-token → vault hook and the 401 challenge (spec §4.1 /mcp row; ENC-5 contract).

The middleware is exercised here in front of a probe app; test_mcp_endpoint.py
proves the same challenge on the real /mcp for initialize and server/discover.
"""

from __future__ import annotations

import json
from collections.abc import Iterator

import pytest
from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient
from starlette.types import Receive, Scope, Send

from tests.mcp_support import EXPIRED_TOKEN, UNKNOWN_TOKEN, FakeTokenResolver, auth
from tests.support import FAKE_TOKEN, T0, VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.deps import Deps, build_deps
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.mcp.auth import (
    GRANT_SCOPE_KEY,
    MCP_SCOPES,
    BearerAuthMiddleware,
    DenyAllTokenResolver,
    TokenResolver,
    VaultGrant,
    mcp_resource_url,
    resource_metadata_url,
)
from totalreclaw_enclave.settings import Settings

METADATA_URL = "https://enclave.test/.well-known/oauth-protected-resource"
CHALLENGE = f'Bearer resource_metadata="{METADATA_URL}"'
INVALID_TOKEN_CHALLENGE = f'Bearer error="invalid_token", resource_metadata="{METADATA_URL}"'


class GrantEcho:
    """The protected app: answers with the grant the middleware stored."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        grant = scope[GRANT_SCOPE_KEY]
        body = json.dumps({"client_id": grant.client_id, "scopes": sorted(grant.scopes)}).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send({"type": "http.response.body", "body": body})


@pytest.fixture
def resolver() -> FakeTokenResolver:
    return FakeTokenResolver()


@pytest.fixture
def client(resolver: FakeTokenResolver) -> Iterator[TestClient]:
    protected = BearerAuthMiddleware(
        GrantEcho(), resolver=resolver, clock=FixedClock(T0), resource_metadata_url=METADATA_URL
    )
    with TestClient(Starlette(routes=[Route("/probe", protected, methods=["POST"])])) as test_client:
        yield test_client


def test_scopes_are_the_spec_scopes() -> None:
    assert MCP_SCOPES == ("memory.read", "memory.write", "account.read")


def test_resource_urls(dev_settings: Settings) -> None:
    assert mcp_resource_url(dev_settings) == "http://127.0.0.1:8080/mcp"
    assert resource_metadata_url(dev_settings) == "http://127.0.0.1:8080/.well-known/oauth-protected-resource"


def test_valid_token_reaches_the_app_with_its_grant(client: TestClient) -> None:
    response = client.post("/probe", headers=auth())
    assert response.status_code == 200
    assert response.json() == {
        "client_id": "dcr_test",
        "scopes": ["account.read", "memory.read", "memory.write"],
    }


def test_missing_credentials_get_the_bare_challenge(client: TestClient) -> None:
    response = client.post("/probe")
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == CHALLENGE
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["error"] == "unauthorized"


@pytest.mark.parametrize(
    "authorization",
    [
        f"Bearer {UNKNOWN_TOKEN}",
        f"Bearer {EXPIRED_TOKEN}",
        f"Basic {FAKE_TOKEN}",
        "Bearer",
        "Bearer two words",
        "Bearer " + "a" * 513,
        "Bearer tökén".encode(),
    ],
    ids=["unknown", "expired-at-now", "basic-scheme", "empty", "spaces", "too-long", "non-ascii"],
)
def test_rejected_tokens_get_the_invalid_token_challenge(
    client: TestClient, authorization: str | bytes
) -> None:
    response = client.post("/probe", headers={"Authorization": authorization})
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == INVALID_TOKEN_CHALLENGE
    assert response.json()["error"] == "invalid_token"


def test_bearer_scheme_is_case_insensitive(client: TestClient) -> None:
    assert client.post("/probe", headers={"Authorization": f"bearer {FAKE_TOKEN}"}).status_code == 200


def test_two_authorization_headers_are_rejected(client: TestClient, resolver: FakeTokenResolver) -> None:
    response = client.post(
        "/probe",
        headers=[("Authorization", f"Bearer {FAKE_TOKEN}"), ("Authorization", f"Bearer {FAKE_TOKEN}")],
    )
    assert response.status_code == 401
    assert resolver.seen == []


class BrokenResolver:
    async def resolve(self, token: str) -> VaultGrant | None:
        raise RuntimeError("no root: " + token)


def test_a_token_that_cannot_be_checked_gets_503_and_no_challenge(
    capsys: pytest.CaptureFixture[str], restore_logging: None
) -> None:
    configure_logging("DEBUG")
    protected = BearerAuthMiddleware(
        GrantEcho(), resolver=BrokenResolver(), clock=FixedClock(T0), resource_metadata_url=METADATA_URL
    )
    with TestClient(Starlette(routes=[Route("/probe", protected, methods=["POST"])])) as test_client:
        response = test_client.post("/probe", headers=auth())
    assert response.status_code == 503
    assert response.headers["retry-after"] == "5"
    assert "www-authenticate" not in response.headers
    log = capsys.readouterr().err
    assert "mcp.auth.unavailable" in log and FAKE_TOKEN not in log


def test_malformed_tokens_never_reach_the_resolver(client: TestClient, resolver: FakeTokenResolver) -> None:
    for authorization in ("Bearer two words", "Bearer " + "a" * 513, f"Basic {FAKE_TOKEN}"):
        client.post("/probe", headers={"Authorization": authorization})
    assert resolver.seen == []


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"vault_id": VAULT_A.upper().replace("0X", "0x")}, "vault_id"),
        ({"vault_id": "0x1234"}, "vault_id"),
        ({"client_id": ""}, "client_id"),
        ({"scopes": frozenset({"memory.read", "admin"})}, "scopes"),
        ({"scopes": {"memory.read"}}, "scopes"),
        ({"expires_at": True}, "expires_at"),
        ({"expires_at": 1.5}, "expires_at"),
        ({"grant_id": ""}, "grant_id"),
        ({"grant_id": "r" * 129}, "grant_id"),
    ],
    ids=[
        "checksummed",
        "short",
        "empty-client",
        "unknown-scope",
        "mutable-set",
        "bool-expiry",
        "float-expiry",
        "empty-ref",
        "long-ref",
    ],
)
def test_invalid_grants_are_refused(overrides: dict[str, object], message: str) -> None:
    fields: dict[str, object] = {
        "vault_id": VAULT_A,
        "client_id": "dcr_test",
        "scopes": frozenset(MCP_SCOPES),
        "expires_at": T0,
        "grant_id": "grant_a",
    }
    fields.update(overrides)
    with pytest.raises(ValueError, match=message):
        VaultGrant(**fields)  # type: ignore[arg-type]


def test_grant_repr_hides_the_vault_address_and_grant_id() -> None:
    grant = VaultGrant(
        vault_id=VAULT_A,
        client_id="dcr_test",
        scopes=frozenset(MCP_SCOPES),
        expires_at=T0,
        grant_id="grant_secret",
    )
    assert VAULT_A not in repr(grant)
    assert "grant_secret" not in repr(grant)


async def test_deny_all_resolver_satisfies_the_protocol_and_denies() -> None:
    resolver = DenyAllTokenResolver()
    assert isinstance(resolver, TokenResolver)
    assert await resolver.resolve("anything") is None


def test_build_deps_carries_the_token_resolver(dev_settings: Settings, clock: FixedClock, deps: Deps) -> None:
    resolver = FakeTokenResolver()
    assert build_deps(dev_settings, clock=clock, token_resolver=resolver).token_resolver is resolver
    assert deps.token_resolver is None
