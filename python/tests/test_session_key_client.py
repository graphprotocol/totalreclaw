"""A client with a key that the owner added to the account on the chain.

``from_bundle(..., strict=True)`` with ``signing.kind == "session-key"``. No test uses the network.
"""
from __future__ import annotations

import json
import time

import httpx
import pytest
import totalreclaw_core
from eth_account import Account

from tests.fakes.fake_erc4337 import VirtualClock, World
from tests.test_strict_client import EDGE, PHRASE_A, _client, relay  # noqa: F401 - fixture
from totalreclaw import client as client_mod
from totalreclaw import userop
from totalreclaw.bundle import parse_bundle_v1
from totalreclaw.client import TotalReclaw
from totalreclaw.userop import SessionKeyInactiveError

pytestmark = pytest.mark.sign_in

ACCOUNT = "0x" + "a1" * 20
KEY = bytes.fromhex("22" * 32)  # a made-up key, for tests only
KEY_ADDRESS = Account.from_key(KEY).address.lower()
COUNTER = int(KEY_ADDRESS, 16) << 64
NOW_PLUS = 4_000_000_000


def bundle():
    full = json.loads(totalreclaw_core.derive_bundle_from_mnemonic(PHRASE_A, 100, "test", ACCOUNT))
    keys = {
        "version": 1, "schema": "vault-keys-v1", "vault": full["vault"], "account": full["account"],
        "provisioned_at": full["provisioned_at"], "provisioned_by": "test",
    }
    return parse_bundle_v1(totalreclaw_core.session_key_bundle(json.dumps(keys), KEY))


class Chain(World):
    """The fake chain, with the key list of the account."""

    def __init__(self) -> None:
        super().__init__()
        self.entry = (EDGE, NOW_PLUS, False)
        self.entry_reads = 0
        self.nonce_calls: list[str] = []
        self.signatures: list[str] = []
        self.sent: list[dict] = []

    def public_rpc(self, method, params):
        if method == "eth_call":
            data = params[0]["data"]
            if data.startswith("0x" + totalreclaw_core.encode_get_session_key(KEY_ADDRESS)[:4].hex()):
                self.entry_reads += 1
                target, until, revoked = self.entry
                words = (int(target, 16), until, int(revoked))
                return {"result": "0x" + "".join(format(w, "064x") for w in words)}
            if params[0]["to"].lower() == userop.ENTRYPOINT_V07.lower():
                self.nonce_calls.append(data)
        return super().public_rpc(method, params)

    def relay_rpc(self, method, params):
        if method == "eth_sendUserOperation":
            self.sent.append(dict(params[0]))
        return super().relay_rpc(method, params)


@pytest.fixture
def chain(relay, monkeypatch):  # noqa: F811
    world = Chain()
    VirtualClock(monkeypatch, world)
    account = world.acct(ACCOUNT)
    account.code_history.append((0, True))
    account.nonce_history.append((0, COUNTER))
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda text: [0.1] * 640)
    yield world
    userop.drop_account(ACCOUNT, give_up=True)


def client(relay, tmp_path):  # noqa: F811
    made = _client(relay, tmp_path)  # only for its transport
    built = TotalReclaw.from_bundle(
        bundle(), strict=True, server_url=made._relay_url, chain_id=100,
        data_edge_address=EDGE, state_dir=tmp_path / "v",
    )
    built._relay.auth._http = made._relay.auth._http
    built._relay._get_http = made._relay._get_http
    return built


def test_the_account_is_the_one_in_the_bundle(relay, tmp_path):  # noqa: F811
    built = client(relay, tmp_path)
    assert built.wallet_address == ACCOUNT
    assert built.account_note is None


def test_only_a_server_client_takes_such_a_bundle():
    with pytest.raises(ValueError, match="session-key"):
        TotalReclaw.from_bundle(bundle(), server_url="https://relay.example.test")


async def test_a_write_uses_the_key_and_its_own_counter(relay, tmp_path, chain):  # noqa: F811
    built = client(relay, tmp_path)
    await built.remember("I like tea", importance=7)
    [op] = chain.sent
    assert int(op["nonce"], 16) == COUNTER
    assert "factory" not in op
    assert op["sender"].lower() == ACCOUNT
    digest = userop.compute_user_op_hash({**op, "signature": "0x"}, userop.ENTRYPOINT_V07, 100)
    signed = bytes.fromhex(op["signature"][2:])
    assert Account._recover_hash(digest, signature=signed).lower() == KEY_ADDRESS
    assert chain.nonce_calls and all(call.endswith(format(int(KEY_ADDRESS, 16), "064x")) for call in chain.nonce_calls)
    # it signs in with the vault's own key: the relay takes no sign-in of a session key
    assert relay.paths("/v1/auth/challenge") == []
    assert all(auth == f"Bearer {bundle().vault.auth_key.hex()}" for auth in relay.paths("/v1/billing/status"))
    await built.close()


@pytest.mark.parametrize("entry", [
    (EDGE, 1, False),                    # ended
    (EDGE, NOW_PLUS, True),              # revoked
    ("0x" + "0" * 40, 0, False),         # not listed
    ("0x" + "c3" * 20, NOW_PLUS, False),  # for another contract
])
@pytest.mark.parametrize("code", ["AA22 expired or not due", "AA24 signature error"])
async def test_a_refused_key_says_connect_again(relay, tmp_path, chain, entry, code):  # noqa: F811
    chain.entry = entry
    chain.send_faults.extend([code] * 20)
    built = client(relay, tmp_path)
    with pytest.raises(SessionKeyInactiveError, match="[Cc]onnect again"):
        await built.remember("I like tea", importance=7)
    assert chain.executed_payloads == [] and len(chain.sent) == 1
    assert userop.take_ended_session_key(ACCOUNT).lower() == KEY_ADDRESS
    assert userop.take_ended_session_key(ACCOUNT) is None
    await built.close()


async def test_a_refusal_of_a_key_that_is_active_is_an_ordinary_error(relay, tmp_path, chain):  # noqa: F811
    chain.send_faults.extend(["AA24 signature error"] * 20)
    built = client(relay, tmp_path)
    with pytest.raises(Exception) as caught:
        await built.remember("I like tea", importance=7)
    assert not isinstance(caught.value, SessionKeyInactiveError)
    assert chain.entry_reads >= 1
    await built.close()


OTHER_KEY_ADDRESS = "0x" + "0" * 39 + "1"  # a smaller counter than KEY's


async def test_the_fate_of_an_earlier_write_is_read_on_its_own_counter(relay, tmp_path, chain):  # noqa: F811
    """A new key (connect again) while a write of the earlier key is open."""
    built = client(relay, tmp_path)
    await built.remember("I like tea", importance=7)
    old = int(chain.sent[0]["nonce"], 16)
    userop.use_session_key(ACCOUNT, OTHER_KEY_ADDRESS)
    asked: list[str] = []
    real = chain.public_rpc

    def public_rpc(method, params):
        if method == "eth_call" and params[0]["to"].lower() == userop.ENTRYPOINT_V07.lower():
            asked.append(params[0]["data"])
        return real(method, params)

    chain.public_rpc = public_rpc
    async with httpx.AsyncClient() as http:
        await userop.get_nonce(http, ACCOUNT, 100, key_of=old)
    assert asked[-1].endswith(format(old >> 64, "064x"))
    userop._apply_executed(ACCOUNT, old, False, True)
    assert userop._floor_of(ACCOUNT) == 0  # a number of the earlier counter
    await built.close()


async def test_a_refused_key_with_an_unreadable_chain_is_an_ordinary_error(relay, tmp_path, chain, monkeypatch):  # noqa: F811
    async def unreadable(*args, **kwargs):
        raise RuntimeError("no answer")

    monkeypatch.setattr(userop, "session_key_active", unreadable)
    chain.send_faults.extend(["AA24 signature error"] * 20)
    built = client(relay, tmp_path)
    with pytest.raises(Exception) as caught:
        await built.remember("I like tea", importance=7)
    assert not isinstance(caught.value, SessionKeyInactiveError)
    assert "no answer" not in str(caught.value) and "AA24" in str(caught.value)
    await built.close()


@pytest.mark.parametrize("reply, says", [
    ({"result": "0x"}, False),                                   # no code
    ({"error": {"code": 3, "message": "execution reverted"}}, False),  # not upgraded
    ({"error": {"code": -32005, "message": "rate limit"}}, None),
    (None, None),                                                # an error page
])
async def test_what_the_node_says_about_a_key(reply, says):
    def answer(request):
        if reply is None:
            return httpx.Response(429, text="<html>slow down</html>")
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, **reply})

    async with httpx.AsyncClient(transport=httpx.MockTransport(answer)) as http:
        asked = userop.session_key_active(http, ACCOUNT, KEY_ADDRESS, 100, EDGE)
        if says is None:
            with pytest.raises(RuntimeError):
                await asked
        else:
            assert await asked is says


@pytest.mark.parametrize("age, fresh", [(5, True), (600, False), (-5, True), (-600, False)])
async def test_a_node_that_stands_still_gives_no_answer(age: int, fresh: bool) -> None:
    asked: list[tuple[str, list]] = []

    def node(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        asked.append((body["method"], body["params"]))
        head = {"number": "0x10", "timestamp": hex(int(time.time()) - age)}
        result = head if body["method"] == "eth_getBlockByNumber" else "0x"
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": result})

    async with httpx.AsyncClient(transport=httpx.MockTransport(node)) as http:
        call = userop.session_key_active(
            http, "0x" + "11" * 20, "0x" + "22" * 20, 100, "0x" + "33" * 20, max_block_age_s=90
        )
        if not fresh:
            with pytest.raises(userop.ChainNodeError, match="old"):
                await call
            return
        assert await call is False
    assert [method for method, _ in asked] == ["eth_getBlockByNumber", "eth_call"]
    assert asked[1][1][1] == "0x10"  # the answer is read at the block that was seen


async def test_an_error_of_the_account_read_is_not_one_of_the_node() -> None:
    def node(request: httpx.Request) -> httpx.Response:
        head = {"number": "0x10", "timestamp": hex(int(time.time()))}
        if json.loads(request.content)["method"] == "eth_getBlockByNumber":
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": head})
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "error": {"message": "out of gas"}})

    async with httpx.AsyncClient(transport=httpx.MockTransport(node)) as http:
        with pytest.raises(RuntimeError) as failed:
            await userop.session_key_active(
                http, "0x" + "11" * 20, "0x" + "22" * 20, 100, "0x" + "33" * 20, max_block_age_s=90
            )
    assert not isinstance(failed.value, userop.ChainNodeError)
