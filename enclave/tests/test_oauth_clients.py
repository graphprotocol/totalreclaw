from __future__ import annotations

import json
import re
from typing import Any

import pytest

from tests.oauth_support import (
    GROK_CB,
    GROK_EXCHANGE,
    connect_sessions,
    insert_vault,
    oauth_client,
    registration,
    registry,
    signed_rows,
)
from tests.support import SENTINELS, VAULT_A
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.clients import (
    ClientRegistration,
    OAuthClient,
    RegistrationRejected,
    touch_client,
    validate_registration,
)
from totalreclaw_enclave.oauth.policy import ALL_SCOPES, DCR_CLIENT_IDLE_TTL_S, GROK_REDIRECT_URIS

# --- RFC 7591 validation -----------------------------------------------------------------


def test_minimal_registration_gets_defaults() -> None:
    reg = validate_registration(registration())
    assert reg == ClientRegistration(redirect_uris=(GROK_CB,), application_type="web", scopes=ALL_SCOPES)


def test_full_registration_keeps_display_fields_and_dedupes_redirects() -> None:
    reg = validate_registration(
        registration(
            redirect_uris=[GROK_CB, GROK_EXCHANGE, GROK_CB],
            application_type="native",
            token_endpoint_auth_method="none",
            response_types=["code"],
            grant_types=["authorization_code", "refresh_token"],
            scope="memory.read account.read",
            client_name="Grok",
            client_uri="https://grok.com",
            software_id="grok-connectors",
            software_version="1.0",
            jwks_uri="https://ignored.example/jwks",
        )
    )
    assert reg.redirect_uris == (GROK_CB, GROK_EXCHANGE)
    assert reg.application_type == "native"
    assert reg.scopes == frozenset({"memory.read", "account.read"})
    assert (reg.client_name, reg.client_uri, reg.software_id, reg.software_version) == (
        "Grok",
        "https://grok.com",
        "grok-connectors",
        "1.0",
    )


@pytest.mark.parametrize(
    "body, error",
    [
        (registration(redirect_uris=None), "invalid_redirect_uri"),
        (registration(redirect_uris=GROK_CB), "invalid_redirect_uri"),
        (registration(redirect_uris=[]), "invalid_redirect_uri"),
        (registration(redirect_uris=[GROK_CB] * 9), "invalid_redirect_uri"),
        (
            registration(redirect_uris=["https://grok.com/connectors-oauth-exchange-code"]),
            "invalid_redirect_uri",
        ),
        (registration(redirect_uris=["https://evil.example/cb"]), "invalid_redirect_uri"),
        (registration(redirect_uris=[7]), "invalid_redirect_uri"),
        (registration(token_endpoint_auth_method="client_secret_post"), "invalid_client_metadata"),
        (registration(token_endpoint_auth_method="private_key_jwt"), "invalid_client_metadata"),
        (registration(application_type="desktop"), "invalid_client_metadata"),
        (registration(response_types=["code", "token"]), "invalid_client_metadata"),
        (registration(grant_types=["client_credentials"]), "invalid_client_metadata"),
        (registration(grant_types=["refresh_token"]), "invalid_client_metadata"),
        (registration(grant_types="authorization_code"), "invalid_client_metadata"),
        (registration(scope="memory.read admin"), "invalid_client_metadata"),
        (registration(scope=["memory.read"]), "invalid_client_metadata"),
        (registration(client_name=7), "invalid_client_metadata"),
        (registration(client_name="x" * 129), "invalid_client_metadata"),
        (registration(client_uri="http://grok.com"), "invalid_client_metadata"),
        ([registration()], "invalid_client_metadata"),
    ],
)
def test_invalid_registrations(body: Any, error: str) -> None:
    with pytest.raises(RegistrationRejected) as info:
        validate_registration(body)
    assert info.value.error == error


def test_rejections_never_echo_request_values() -> None:
    bodies = [
        registration(redirect_uris=["https://evil.example/penicillin-locker"]),
        registration(application_type="penicillin"),
        registration(scope="locker"),
        registration(client_name="locker\n"),
    ]
    for body in bodies:
        with pytest.raises(RegistrationRejected) as info:
            validate_registration(body)
        assert not any(s in info.value.description for s in SENTINELS)


# --- DCR storage and idle expiry -----------------------------------------------------


async def test_register_stores_and_returns_the_rfc7591_response(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock)
    body = await clients.register(validate_registration(registration(client_name="Grok")))
    assert re.fullmatch(r"dcr_[A-Za-z0-9_-]{22}", body["client_id"])
    assert body == {
        "client_id": body["client_id"],
        "client_id_issued_at": clock.now(),
        "redirect_uris": [GROK_CB],
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "application_type": "web",
        "scope": "account.read memory.read memory.write",
        "client_name": "Grok",
    }
    assert "client_secret" not in body
    client = await clients.get(body["client_id"])
    assert client == OAuthClient(body["client_id"], "dcr", (GROK_CB,), ALL_SCOPES, "Grok")


async def test_registered_scope_limits_the_client(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock)
    body = await clients.register(validate_registration(registration(scope="memory.read")))
    client = await clients.get(body["client_id"])
    assert client is not None and client.scopes == frozenset({"memory.read"})


async def test_dcr_client_expires_after_90_idle_days_unless_used(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock)
    idle = (await clients.register(validate_registration(registration())))["client_id"]
    used = (await clients.register(validate_registration(registration())))["client_id"]
    clock.advance(DCR_CLIENT_IDLE_TTL_S - 1)
    await db.run(lambda conn: touch_client(conn, used, clock.now()))
    assert await clients.get(idle) is not None
    clock.advance(1)
    assert await clients.get(idle) is None
    assert await clients.get(used) is not None
    assert await clients.sweep() == 1
    assert await db.fetchone("SELECT 1 FROM oauth_clients WHERE client_id = ?", (idle,)) is None


async def test_unknown_and_oversized_client_ids(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock)
    assert await clients.get("dcr_unknown") is None
    assert await clients.get("") is None
    assert await clients.get("x" * 513) is None


# --- preregistered --------------------------------------------------------------------


async def test_preregistered_grok_is_seeded_idempotently_and_never_expires(
    db: Database, clock: FixedClock
) -> None:
    clients = registry(db, clock)
    await clients.seed_preregistered()
    await clients.seed_preregistered()
    clock.advance(10 * DCR_CLIENT_IDLE_TTL_S)
    assert await clients.sweep() == 0
    assert await clients.get("grok") == OAuthClient("grok", "preregistered", GROK_REDIRECT_URIS, ALL_SCOPES)
    count = await db.fetchone("SELECT count(*) FROM oauth_clients WHERE client_id = 'grok'")
    assert count[0] == 1


# --- what is registered, and how much is kept -----------------------------------------------


def test_only_allowed_callbacks_are_registered_and_the_application_type_is_optional() -> None:
    reg = validate_registration(
        registration(
            redirect_uris=["cursor://callback", GROK_EXCHANGE, "https://evil.example/cb"],
            application_type=None,
        )
    )
    assert reg.redirect_uris == (GROK_EXCHANGE,) and reg.application_type == "web"


async def test_a_url_is_an_unknown_client(db: Database, clock: FixedClock) -> None:
    assert await registry(db, clock).get("https://client.example/oauth/client.json") is None


async def test_a_changed_row_adds_no_callback(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock)
    body = await clients.register(validate_registration(registration()))
    await db.execute(
        "UPDATE oauth_clients SET redirect_uris = ? WHERE client_id = ?",
        (json.dumps(["https://evil.example/cb", GROK_CB]), body["client_id"]),
    )
    client = await clients.get(body["client_id"])
    assert client is not None and client.redirect_uris == (GROK_CB,)


async def test_a_full_store_drops_the_oldest_unused_client_and_never_a_connected_one(
    db: Database, clock: FixedClock
) -> None:
    clients = registry(db, clock, max_unconnected=3)

    async def register() -> str:
        clock.advance(1)
        return (await clients.register(validate_registration(registration())))["client_id"]

    connected = await register()
    await insert_vault(db, VAULT_A, clock.now())
    now = clock.now()
    grant = {
        "grant_id": "g",
        "vault_id": VAULT_A,
        "client_id": connected,
        "scopes": "memory.read",
        "resource": "r",
        "started_at": now,
        "refresh_hash": "0" * 64,
        "refreshed_at": now,
        "hour_started_at": now,
        "hour_count": 0,
        "repeat_count": 0,
        "repeat_streak": 0,
        "expires_at": now + 3600,
    }
    await db.run(lambda conn: signed_rows(db, clock).insert(conn, "grants", grant))
    others = [await register() for _ in range(5)]
    kept = {client_id for client_id in (connected, *others) if await clients.get(client_id) is not None}
    assert kept == {connected, *others[-3:]}


async def test_a_full_store_keeps_a_client_with_an_open_sign_in(db: Database, clock: FixedClock) -> None:
    clients = registry(db, clock, max_unconnected=2)
    signing_in = (await clients.register(validate_registration(registration())))["client_id"]
    await connect_sessions(db, clock).create(
        client=oauth_client(signing_in),
        redirect_uri=GROK_CB,
        state=None,
        code_challenge="A" * 43,
        resource="r",
        scopes=ALL_SCOPES,
    )
    for _ in range(4):
        clock.advance(1)
        await clients.register(validate_registration(registration()))
    assert await clients.get(signing_in) is not None


@pytest.mark.parametrize("change", ["redirect_uris = '7'", "metadata = '[]'", "metadata = 'x'"])
async def test_a_client_row_that_is_not_ours_is_an_unknown_client(
    db: Database, clock: FixedClock, change: str
) -> None:
    clients = registry(db, clock)
    client_id = (await clients.register(validate_registration(registration())))["client_id"]
    await db.execute(f"UPDATE oauth_clients SET {change}")
    assert await clients.get(client_id) is None
