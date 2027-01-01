"""Connect with a key that is made per sign-in and that the owner adds to the account."""

from __future__ import annotations

import dataclasses
import hashlib
import json
from base64 import urlsafe_b64decode
from collections.abc import Iterator
from typing import Any

import pytest
from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, envelope
from tests.test_invitations import new_session, said
from tests.test_oauth_flow import build_oauth_app
from totalreclaw_enclave import connect as connect_module
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.settings import Settings


class Chain:
    """Which keys the accounts hold."""

    def __init__(self) -> None:
        self.added: set[tuple[str, str]] = set()
        self.broken = False

    async def active(self, http: Any, account: str, key: str, chain_id: int, data_edge: str) -> bool:
        if self.broken:
            raise RuntimeError("no answer")
        return (account, key) in self.added


@pytest.fixture
def chain(monkeypatch: pytest.MonkeyPatch) -> Chain:
    made = Chain()
    monkeypatch.setattr(connect_module, "session_key_active", made.active)
    return made


@pytest.fixture
def client(dev_settings: Settings, clock: FixedClock, chain: Chain) -> Iterator[TestClient]:
    settings = dataclasses.replace(dev_settings, session_keys=True)
    with TestClient(
        build_oauth_app(settings, clock), base_url=settings.public_url, follow_redirects=False
    ) as http:
        yield http


def account_of(phrase: str) -> str:
    return str(bundle_of(phrase)["account"]["smart_account"]).lower()


def vault_keys(phrase: str) -> dict[str, Any]:
    full = bundle_of(phrase)
    return {
        "version": 1,
        "schema": "vault-keys-v1",
        "vault": full["vault"],
        "account": full["account"],
        "provisioned_at": full["provisioned_at"],
        "provisioned_by": "spa-connect",
    }


def offer_of(client: TestClient, session_id: str) -> dict[str, Any]:
    return dict(client.get(f"/connect/{session_id}/attestation").json())


def send(client: TestClient, session: tuple[str, str], plaintext: dict[str, Any], kind: str) -> Any:
    session_id, eph_pub = session
    body = envelope(session_id, eph_pub, json.dumps(plaintext).encode()) | {"payload_type": kind}
    return client.post(f"/connect/{session_id}/complete", json=body)


def stored(client: TestClient) -> list[dict[str, Any]]:
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    return [dict(r) for r in client.portal.call(db.fetchall, "SELECT * FROM vaults")]  # type: ignore[union-attr]


def test_the_proof_covers_the_address_of_the_key(client: TestClient) -> None:
    session_id, _ = new_session(client)
    offer = offer_of(client, session_id)
    assert offer == offer_of(client, session_id)  # one key per sign-in
    eph = urlsafe_b64decode(offer["eph_pub"] + "=")
    bound = hashlib.sha256(
        b"tr-connect-v3"
        + session_id.encode()
        + eph
        + bytes.fromhex(offer["session_key"][2:])
        + offer["assistant"].encode()
    ).digest()
    assert bytes.fromhex(offer["quote"]).endswith(bound + urlsafe_b64decode(offer["nonce"] + "="))
    assert offer_of(client, new_session(client)[0])["session_key"] != offer["session_key"]


def test_keys_are_stored_only_when_the_account_has_the_key(client: TestClient, chain: Chain) -> None:
    session = new_session(client)
    keys, account = vault_keys(PHRASE_A), account_of(PHRASE_A)
    address = offer_of(client, session[0])["session_key"]
    assert said(send(client, session, keys, "vault-keys-v1")) == (409, "key_not_on_chain")
    chain.broken = True
    assert said(send(client, session, keys, "vault-keys-v1")) == (503, "chain_unreachable")
    chain.broken = False
    chain.added.add((account_of(PHRASE_B), address))  # added to another account
    assert said(send(client, session, keys, "vault-keys-v1")) == (409, "key_not_on_chain")
    assert stored(client) == []
    chain.added.add((account, address))
    done = send(client, session, keys, "vault-keys-v1")
    assert done.status_code == 200 and done.json()["continue_token"]
    [row] = stored(client)
    assert row["vault_id"] == account and row["signing_kind"] == "session-key"
    assert said(send(client, session, keys, "vault-keys-v1")) == (409, "already_connected")


def test_a_key_that_can_sign_is_not_taken(client: TestClient, chain: Chain) -> None:
    session = new_session(client)
    assert said(send(client, session, bundle_of(PHRASE_A), "derived-bundle-v1")) == (400, "not_readable")
    assert said(send(client, session, bundle_of(PHRASE_A), "vault-keys-v1")) == (422, "bundle_not_valid")
    assert stored(client) == []


def test_without_the_setting_nothing_changes(dev_settings: Settings, clock: FixedClock) -> None:
    assert dev_settings.session_keys is False
    app = build_oauth_app(dev_settings, clock)
    with TestClient(app, base_url=dev_settings.public_url, follow_redirects=False) as http:
        session_id, _ = new_session(http)
        assert "session_key" not in offer_of(http, session_id)
