"""Connect with a key that is made per sign-in and that the owner adds to the account."""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import time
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
from totalreclaw import userop

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, envelope, session_of
from tests.fake_relay import FakeRelay
from tests.mcp_support import legacy_body, legacy_headers
from tests.memory_support import Host
from tests.oauth_support import authorize_params, code_form, pkce_pair
from tests.session_keys_support import KeyWorld
from tests.test_connect import browser
from tests.test_connections import PHRASE_OPERATOR, end, listed, signed_in
from tests.test_invitations import HOST, key_of, new_session, said
from tests.test_invitations import operate as operator_order
from tests.test_oauth_flow import build_oauth_app
from totalreclaw_enclave import connect as connect_module
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.connect import bundle_aad, keys_text, parse_signed_keys, signer_of
from totalreclaw_enclave.memory import descriptions as say
from totalreclaw_enclave.memory import key_checks
from totalreclaw_enclave.memory.tools import MemoryTools
from totalreclaw_enclave.settings import Settings


class Chain:
    """Which keys the accounts hold."""

    def __init__(self) -> None:
        self.added: set[tuple[str, str]] = set()
        self.broken = False
        self.asked = 0
        self.answer: Any = None

    async def active(
        self, http: Any, account: str, key: str, chain_id: int, data_edge: str, **_: Any
    ) -> bool:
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
    monkeypatch.setattr(key_checks, "session_key_active", made.active)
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


def key_rows(client: TestClient) -> list[str]:
    db = client.app.state.deps.db  # type: ignore[attr-defined]
    found = client.portal.call(db.fetchall, "SELECT key_address FROM connection_keys ORDER BY rowid")  # type: ignore[union-attr]
    return [row["key_address"] for row in found]


def test_each_connection_has_its_own_key(client: TestClient, chain: Chain, clock: FixedClock) -> None:
    _, first = connection(client, chain)
    clock.advance(60)
    _, second = connection(client, chain)
    assert first != second and key_rows(client) == [first, second]
    deps = client.app.state.deps  # type: ignore[attr-defined]
    account = account_of(PHRASE_A)
    [row] = stored(client)  # the vault's row holds neither of the keys
    bundle = deps.require_sealer().open_for_vault(account, row["sealed_bundle"], aad=bundle_aad(account))
    in_vault = str(totalreclaw_core.parse_bundle_v1(bundle.decode())["signing"]["address"]).lower()
    assert in_vault not in (first, second)
    header = signed_in(client, PHRASE_A)
    newest, oldest = listed(client, header)
    assert (newest["key"], oldest["key"]) == (second, first)
    assert end(client, header, newest["id"]).status_code == 204
    assert key_rows(client) == [first]


def test_a_connection_that_the_host_ends_keeps_no_key(client: TestClient, chain: Chain) -> None:
    _, first = connection(client, chain)
    tokens, _ = connection(client, chain)
    revoked = client.post("/oauth/revoke", data={"token": tokens["refresh_token"], "client_id": "grok"})
    assert revoked.status_code == 200 and key_rows(client) == [first]


def test_an_erase_takes_the_keys(dev_settings: Settings, clock: FixedClock, chain: Chain) -> None:
    operator = totalreclaw_core.derive_eoa_address(PHRASE_OPERATOR).lower()
    settings = dataclasses.replace(dev_settings, session_keys=True, operator_address=operator)
    with browser(settings, clock) as http:
        connection(http, chain)
        new_session(http)
        connection(http, chain, PHRASE_B)
        assert len(key_rows(http)) == 2
        erase = operator_order(http, "erase", PHRASE_A)
        assert erase["erased"] is True
        assert len(key_rows(http)) == 1


# -- the chain check and the writes -----------------------------------------


@pytest.fixture
def keys(relay: FakeRelay, monkeypatch: pytest.MonkeyPatch) -> KeyWorld:
    world = KeyWorld(relay, PHRASE_A)
    monkeypatch.setattr(connect_module, "session_key_active", world.active)
    monkeypatch.setattr(key_checks, "session_key_active", world.active)
    monkeypatch.setattr(key_checks, "AGAIN_S", 0.0)
    monkeypatch.setattr(key_checks, "GRACE_S", 600)
    return world


@pytest.fixture
def server(
    dev_settings: Settings,
    clock: FixedClock,
    relay: FakeRelay,
    keys: KeyWorld,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[TestClient]:
    made: list[MemoryTools] = []
    build = MemoryTools.__init__

    def keep(self: MemoryTools, *args: Any, **kw: Any) -> None:
        build(self, *args, **kw)
        made.append(self)

    monkeypatch.setattr(MemoryTools, "__init__", keep)
    settings = dataclasses.replace(dev_settings, session_keys=True, relay_url=relay.url)
    with browser(settings, clock) as http:
        http.memory = made[0]  # type: ignore[attr-defined]
        yield http


class Assistant(Host):
    """One connection, with the address of its key."""

    def __init__(self, server: TestClient, keys: KeyWorld, clock: FixedClock) -> None:
        clock.advance(60)
        tokens, self.key = connection(server, SimpleNamespace(added=keys))  # type: ignore[arg-type]
        self.http, self.token = server, tokens["access_token"]
        self.key = self.key.lower()

    def refused(self) -> bool:
        body = legacy_body("tools/call", {"name": "totalreclaw_status", "arguments": {}})
        return self.http.post("/mcp", json=body, headers=legacy_headers(self.token)).status_code == 401


@pytest.mark.parametrize("which", [0, 1], ids=["older", "newer"])
@pytest.mark.parametrize("tool", ["recall", "remember"])
def test_a_key_turned_off_on_the_chain_stops_its_assistant_only(
    server: TestClient, keys: KeyWorld, clock: FixedClock, which: int, tool: str
) -> None:
    both = [Assistant(server, keys, clock), Assistant(server, keys, clock)]
    for one, text in zip(both, ("User has a cat", "User plays the piano"), strict=True):
        assert "error" not in one.save(text)
    off, other = both[which], both[1 - which]
    keys.turn_off(off.key)
    clock.advance(key_checks.RECHECK_S)
    arguments = {"query": "cat"} if tool == "recall" else {"facts": [{"text": "User likes tea"}]}
    sent = len(keys.used)
    assert off.call(tool, **arguments) == {"error": say.CONNECT_AGAIN}
    assert off.refused() and key_rows(server) == [other.key] and len(keys.used) == sent
    assert "error" not in other.save("User lives in Lisbon")
    assert keys.used[-1] == other.key and len(other.texts("Lisbon cat piano")) == 3


def test_the_last_key_turned_off_deletes_the_keys_of_the_vault(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    only = Assistant(server, keys, clock)
    only.save("User lives in Lisbon")
    told: list[str] = []
    server.app.state.deps.on_vault_removed.append(told.append)  # type: ignore[attr-defined]
    keys.turn_off(only.key)
    clock.advance(key_checks.RECHECK_S)
    assert only.call("recall", query="Lisbon") == {"error": say.CONNECT_AGAIN}
    assert stored(server) == [] and key_rows(server) == []
    assert told == [account_of(PHRASE_A)]


def test_without_an_answer_of_the_chain_a_connection_goes_on_for_a_while(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    only = Assistant(server, keys, clock)
    only.save("User lives in Lisbon")
    keys.broken = True
    clock.advance(key_checks.RECHECK_S)
    assert only.texts("Lisbon")
    clock.advance(key_checks.GRACE_S)
    assert only.call("recall", query="Lisbon") == {"error": say.TRY_LATER}
    assert only.call("remember", facts=[{"text": "User likes tea"}]) == {"error": say.TRY_LATER}
    assert len(stored(server)) == 1 and key_rows(server) == [only.key]
    keys.broken = False
    clock.advance(key_checks.RETRY_S)
    assert only.texts("Lisbon")


def test_a_write_that_finds_its_key_ended_says_so_and_ends_the_connection(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    other, off = Assistant(server, keys, clock), Assistant(server, keys, clock)
    keys.turn_off(off.key)  # no check is due yet: the write finds it
    answer = off.call("remember", facts=[{"text": "User likes tea"}])
    assert answer["notice"] == say.CONNECT_AGAIN
    assert off.refused() and key_rows(server) == [other.key]
    assert "error" not in other.save("User likes tea")


def test_a_write_goes_on_with_another_key_after_one_that_ended(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    first, newest = Assistant(server, keys, clock), Assistant(server, keys, clock)
    keys.turn_off(newest.key)  # writes use the newest key that passed the check
    answer = first.call("remember", facts=[{"text": "User likes tea"}])
    assert answer["notice"] == say.TRY_AGAIN
    assert key_rows(server) == [first.key]
    assert "error" not in first.save("User likes tea")
    assert keys.used[-1] == first.key


def test_an_open_write_of_an_ended_key_blocks_nothing(
    server: TestClient, keys: KeyWorld, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    first, newest = Assistant(server, keys, clock), Assistant(server, keys, clock)
    for name in userop.PROFILES:
        monkeypatch.setitem(userop.PROFILES, name, {**userop.PROFILES[name], "gate": 1.0})
    monkeypatch.setattr(userop, "GONE_GRACE_S", 0.3)
    keys.world.drop_next = 99
    keys.world.status_lies["*"] = 10**6  # the bundler goes on calling it under way
    newest.call("remember", facts=[{"text": "User lives in Lisbon"}])
    account = account_of(PHRASE_A)
    assert userop.pending_records(account)
    keys.turn_off(newest.key)
    keys.world.drop_next = 0
    header = signed_in(server, PHRASE_A)
    [gone] = [one for one in listed(server, header) if one["key"] == newest.key]
    assert end(server, header, gone["id"]).status_code == 204
    assert "error" not in first.save("User drinks green tea")
    assert keys.used[-1] == first.key and not userop.pending_records(account)
    assert "error" not in first.save("User lives in Lisbon")  # forgotten as sent, so stored now
    assert keys.used[-1] == first.key
    assert sorted(first.texts("Lisbon green tea")) == ["User drinks green tea", "User lives in Lisbon"]


def test_a_search_does_not_wait_for_an_open_write_after_a_new_sign_in(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    first = Assistant(server, keys, clock)
    first.texts("warm")
    keys.world.mine_delay = 30.0
    first.call("remember", facts=[{"text": "User lives in Lisbon"}])
    Assistant(server, keys, clock)
    before = time.monotonic()
    assert "error" not in first.call("recall", query="Lisbon")
    assert time.monotonic() - before < 5


def test_one_chain_question_for_each_account(client: TestClient, chain: Chain) -> None:
    session = new_session(client)
    sealed = signed(client, session, vault_keys(PHRASE_A))
    held: list[Any] = []

    async def while_one_is_open(http: Any, account: str, *rest: Any, **_: Any) -> bool:
        held.append(await asyncio.to_thread(send, client, session, sealed, "vault-keys-v1"))
        return False

    chain.answer = while_one_is_open
    assert said(send(client, session, sealed, "vault-keys-v1")) == (409, "key_not_on_chain")
    assert [said(one) for one in held] == [(503, "busy")]
    chain.answer = None
    assert said(send(client, session, sealed, "vault-keys-v1")) == (409, "key_not_on_chain")


def test_one_no_is_asked_again(
    server: TestClient, keys: KeyWorld, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    only = Assistant(server, keys, clock)
    only.save("User lives in Lisbon")
    answers = [False, True]  # a node that was behind for one read

    async def behind_once(*args: Any, **kw: Any) -> bool:
        return answers.pop(0)

    monkeypatch.setattr(key_checks, "session_key_active", behind_once)
    clock.advance(key_checks.RECHECK_S)
    assert only.texts("Lisbon") and answers == [] and key_rows(server) == [only.key]


def test_one_failed_answer_counts_for_every_connection(
    server: TestClient, keys: KeyWorld, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    both = [Assistant(server, keys, clock), Assistant(server, keys, clock)]
    asked: list[Any] = []

    async def broken(*args: Any, **kw: Any) -> bool:
        asked.append(args)
        raise userop.ChainNodeError("no answer")

    monkeypatch.setattr(key_checks, "session_key_active", broken)
    clock.advance(key_checks.RECHECK_S)
    for one in both:
        assert "error" not in one.call("recall", query="anything")
    assert len(asked) == 1
    clock.advance(key_checks.RETRY_S)
    both[1].call("recall", query="anything")
    assert len(asked) == 2


def test_an_old_assistant_does_not_delete_a_new_sign_in(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    old = Assistant(server, keys, clock)
    old.save("User lives in Lisbon")
    keys.turn_off(old.key)
    clock.advance(key_checks.RECHECK_S)
    # The user connects again and has sent the keys; the assistant has no tokens yet.
    verifier, challenge = pkce_pair()
    link = server.get("/oauth/authorize", params=authorize_params("grok", challenge)).headers["location"]
    session_id = session_of(link)
    offer = offer_of(server, session_id)
    keys.add(offer["session_key"])
    session = (session_id, offer["eph_pub"])
    sealed = signed(server, session, vault_keys(PHRASE_A))
    token = send(server, session, sealed, "vault-keys-v1").json()["continue_token"]
    assert old.call("recall", query="Lisbon") == {"error": say.CONNECT_AGAIN}
    back = server.get("/oauth/authorize/continue", params={"cs": session_id, "ct": token})
    code = parse_qs(urlsplit(back.headers["location"]).query)["code"][0]
    assert server.post("/oauth/token", data=code_form(code, verifier)).status_code == 200
    assert key_rows(server) == [offer["session_key"].lower()]


def test_a_failed_read_of_one_account_counts_for_its_connection_only(
    server: TestClient, keys: KeyWorld, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    mine, theirs = Assistant(server, keys, clock), Assistant(server, keys, clock)
    asked: list[str] = []

    async def theirs_fails(http: Any, account: str, key: str, *args: Any, **kw: Any) -> bool:
        asked.append(key)
        if key == theirs.key:  # the code of that account answers with an error of the node
            raise RuntimeError("eth_call failed: out of gas")
        return True

    monkeypatch.setattr(key_checks, "session_key_active", theirs_fails)
    clock.advance(key_checks.RECHECK_S)
    theirs.call("recall", query="anything")
    theirs.call("recall", query="anything")
    assert asked == [theirs.key]  # not asked again at once
    assert "error" not in mine.call("recall", query="anything")
    assert asked == [theirs.key, mine.key]
    clock.advance(key_checks.RETRY_S)
    theirs.call("recall", query="anything")
    assert asked == [theirs.key, mine.key, theirs.key]


def test_a_check_from_ahead_of_the_clock_is_asked_again(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    host = Assistant(server, keys, clock)
    host.save("User lives in Lisbon")
    clock.advance(key_checks.RECHECK_S)
    host.save("User has a cat")  # the chain said yes now
    keys.turn_off(host.key)
    clock.advance(-2 * key_checks.RECHECK_S)  # the clock is set back
    assert host.call("recall", query="Lisbon") == {"error": say.CONNECT_AGAIN}


def test_a_check_from_ahead_of_the_clock_gives_no_grace(
    server: TestClient, keys: KeyWorld, clock: FixedClock
) -> None:
    host = Assistant(server, keys, clock)
    host.save("User lives in Lisbon")
    clock.advance(key_checks.RECHECK_S)
    host.save("User has a cat")  # the chain said yes now
    keys.broken = True
    clock.advance(-2 * key_checks.RECHECK_S)
    assert "error" in host.call("recall", query="Lisbon")
