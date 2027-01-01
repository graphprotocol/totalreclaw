"""Connect with a key that is made per sign-in and that the owner adds to the account."""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
from base64 import urlsafe_b64decode
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
import totalreclaw_core
from eth_account import Account
from eth_account.messages import encode_defunct
from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, envelope, session_of
from tests.oauth_support import authorize_params, code_form, pkce_pair
from tests.test_connect import browser
from tests.test_connections import listed, signed_in
from tests.test_invitations import HOST, key_of, new_session, said
from tests.test_oauth_flow import build_oauth_app
from totalreclaw_enclave import connect as connect_module
from totalreclaw_enclave import connection_keys
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.connect import bundle_aad, keys_text, parse_signed_keys, signer_of
from totalreclaw_enclave.memory import descriptions as say
from totalreclaw_enclave.memory import tools as tools_module
from totalreclaw_enclave.memory.tools import MemoryTools
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.settings import Settings


class Chain:
    """Which keys the accounts hold."""

    def __init__(self) -> None:
        self.added: set[tuple[str, str]] = set()
        self.broken = False
        self.asked = 0
        self.answer: Any = None

    async def active(self, http: Any, account: str, key: str, chain_id: int, data_edge: str) -> bool:
        self.asked += 1
        if self.answer is not None:
            return await self.answer(http, account, key, chain_id, data_edge)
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
    settings = dataclasses.replace(dev_settings, session_keys=True, max_vaults=1)
    with browser(settings, clock) as http:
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


def signed(
    client: TestClient, session: tuple[str, str], keys: dict[str, Any], owner: str = PHRASE_A, **other: Any
) -> dict[str, Any]:
    """What the page seals: the vault keys and the owner's signature over them."""
    session_id = session[0]
    vault_keys = json.dumps(keys)
    text = keys_text(
        other.get("server", HOST),
        other.get("for_sign_in", session_id),
        other.get("key", offer_of(client, session_id)["session_key"]),
        keys["account"]["smart_account"].lower(),
        100,
        other.get("text_of", vault_keys),
    )
    signature = Account.sign_message(encode_defunct(text=text), key_of(owner)).signature
    return {"v": 1, "vault_keys": vault_keys, "owner_signature": "0x" + bytes(signature).hex()}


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
    sealed = signed(client, session, keys)
    assert said(send(client, session, sealed, "vault-keys-v1")) == (
        409,
        "key_not_on_chain",
    )
    chain.broken = True
    assert said(send(client, session, sealed, "vault-keys-v1")) == (
        503,
        "chain_unreachable",
    )
    chain.broken = False
    chain.added.add((account_of(PHRASE_B), address))  # added to another account
    assert said(send(client, session, sealed, "vault-keys-v1")) == (
        409,
        "key_not_on_chain",
    )
    assert stored(client) == []
    chain.added.add((account, address))
    done = send(client, session, sealed, "vault-keys-v1")
    assert done.status_code == 200 and done.json()["continue_token"]
    [row] = stored(client)
    assert row["vault_id"] == account and row["signing_kind"] == "session-key"
    assert said(send(client, session, sealed, "vault-keys-v1")) == (
        409,
        "already_connected",
    )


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


def test_only_the_owner_can_send_the_keys_of_an_account(client: TestClient, chain: Chain) -> None:
    session = new_session(client)
    keys, account = vault_keys(PHRASE_A), account_of(PHRASE_A)
    chain.added.add((account, offer_of(client, session[0])["session_key"]))
    asked_before = chain.asked
    not_the_owner = (403, "not_signed_by_the_owner")
    wrong = [
        signed(client, session, keys, owner=PHRASE_B),
        signed(client, session, keys, server="other.example.test"),
        signed(client, session, keys, for_sign_in=new_session(client)[0]),
        signed(client, session, keys, key="0x" + "11" * 20),
        signed(client, session, keys, text_of=json.dumps(vault_keys(PHRASE_B))),
    ]
    for plaintext in wrong:
        assert said(send(client, session, plaintext, "vault-keys-v1")) == not_the_owner
    assert said(send(client, session, keys, "vault-keys-v1")) == (422, "bundle_not_valid")
    assert stored(client) == [] and chain.asked == asked_before


def test_a_server_that_is_full_does_not_ask_the_chain(client: TestClient, chain: Chain) -> None:
    for phrase in (PHRASE_A, PHRASE_B):
        session = new_session(client)
        keys = vault_keys(phrase)
        chain.added.add((account_of(phrase), offer_of(client, session[0])["session_key"]))
        answer = send(client, session, signed(client, session, keys, owner=phrase), "vault-keys-v1")
        assert said(answer) == ((200, None) if phrase == PHRASE_A else (503, "full"))
    assert chain.asked == 1
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    left = client.portal.call(db.fetchall, "SELECT * FROM connect_session_keys")  # type: ignore[union-attr]
    assert len(left) == 1  # the stored sign-in keeps no key of its own


def test_the_shared_vector_of_the_signature() -> None:
    path = Path(__file__).parents[2] / "tests/parity/fixtures/connect-keys-signature-v1.json"
    v = json.loads(path.read_text())
    text = keys_text(
        v["server"],
        v["session"],
        v["session_key"],
        v["smart_account"].lower(),
        v["chain_id"],
        v["vault_keys"],
    )
    assert text == v["text"]
    assert signer_of(text, v["signature"]) == v["owner"]
    assert parse_signed_keys(v["plaintext"].encode()) == (v["vault_keys"], v["signature"])
    assert str(totalreclaw_core.smart_account_address(v["owner"])).lower() == v["smart_account"].lower()


def connection(client: TestClient, chain: Chain, phrase: str = PHRASE_A) -> tuple[dict[str, Any], str]:
    """A whole connect. Returns the tokens and the address of the connection's key."""
    verifier, challenge = pkce_pair()
    link = client.get("/oauth/authorize", params=authorize_params("grok", challenge)).headers["location"]
    session_id = session_of(link)
    offer = offer_of(client, session_id)
    session = (session_id, offer["eph_pub"])
    chain.added.add((account_of(phrase), offer["session_key"]))
    sealed = signed(client, session, vault_keys(phrase), owner=phrase)
    token = send(client, session, sealed, "vault-keys-v1").json()["continue_token"]
    back = client.get("/oauth/authorize/continue", params={"cs": session_id, "ct": token})
    code = parse_qs(urlsplit(back.headers["location"]).query)["code"][0]
    return client.post("/oauth/token", data=code_form(code, verifier)).json(), offer["session_key"]


def key_in_use(client: TestClient) -> str | None:
    """The address of the key that the vault of PHRASE_A is written with."""
    deps = client.app.state.deps  # type: ignore[attr-defined]
    rows = SignedRows(deps.require_sealer(), deps.audit)
    account = account_of(PHRASE_A)

    def read(conn: Any) -> str | None:
        sealed = connection_keys.in_use(conn, rows, account, deps.clock.now(), 90 * 86400)
        if sealed is None:
            return None
        bundle = deps.require_sealer().open_for_vault(account, sealed, aad=bundle_aad(account))
        return str(totalreclaw_core.parse_bundle_v1(bundle.decode())["signing"]["address"]).lower()

    return client.portal.call(deps.db.run, read)  # type: ignore[union-attr, no-any-return]


def test_each_connection_has_its_own_key(client: TestClient, chain: Chain, clock: FixedClock) -> None:
    _, first = connection(client, chain)
    clock.advance(60)
    _, second = connection(client, chain)
    assert first != second and key_in_use(client) == second
    header = signed_in(client, PHRASE_A)
    newest, oldest = listed(client, header)
    assert (newest["key"], oldest["key"]) == (second, first)
    assert client.delete(f"/connections/{newest['id']}", headers=header).status_code == 204
    assert key_in_use(client) == first


def test_a_refused_key_is_left_out(client: TestClient, chain: Chain, clock: FixedClock) -> None:
    _, first = connection(client, chain)
    clock.advance(60)
    _, second = connection(client, chain)
    deps = client.app.state.deps  # type: ignore[attr-defined]
    rows = SignedRows(deps.require_sealer(), deps.audit)

    def refuse(key: str) -> bool:
        return client.portal.call(  # type: ignore[union-attr, no-any-return]
            deps.db.run,
            lambda conn: connection_keys.mark_ended(
                conn, rows, account_of(PHRASE_A), key, clock.now(), 90 * 86400
            ),
        )

    assert refuse(second) is True and key_in_use(client) == first
    assert refuse(first) is False and key_in_use(client) is None  # reading goes on with the vault's


@pytest.mark.parametrize("other, notice", [(True, say.TRY_AGAIN), (False, say.CONNECT_AGAIN)])
async def test_a_write_says_that_its_key_ended(
    monkeypatch: pytest.MonkeyPatch, other: bool, notice: str
) -> None:
    async def key_ended(vault_id: str, key: str) -> bool:
        assert (vault_id, key) == ("0xacc", "0xkey")
        return other

    monkeypatch.setattr(tools_module, "take_ended_session_key", lambda sender: "0xkey")
    told = await MemoryTools._told_of_key(
        SimpleNamespace(sessions=SimpleNamespace(key_ended=key_ended)),  # type: ignore[arg-type]
        SimpleNamespace(vault_id="0xacc"),  # type: ignore[arg-type]
        {"error": "x"},
    )
    assert told == {"error": "x", "notice": notice}


def test_one_chain_question_for_each_account(client: TestClient, chain: Chain) -> None:
    session = new_session(client)
    sealed = signed(client, session, vault_keys(PHRASE_A))
    held: list[Any] = []

    async def while_one_is_open(http: Any, account: str, *rest: Any) -> bool:
        held.append(await asyncio.to_thread(send, client, session, sealed, "vault-keys-v1"))
        return False

    chain.answer = while_one_is_open
    assert said(send(client, session, sealed, "vault-keys-v1")) == (409, "key_not_on_chain")
    assert [said(one) for one in held] == [(503, "busy")]
    chain.answer = None
    assert said(send(client, session, sealed, "vault-keys-v1")) == (409, "key_not_on_chain")
