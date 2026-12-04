"""internal#871: a running client re-reads the DataEdge address after the relay
rejects a write at the sponsor stage (``sponsorship_call_not_allowed``).

The real ``TotalReclaw`` client and the real userop layer run on the fake
ERC-4337 world (``tests/fakes/fake_erc4337.py``); billing is a small stub.
"""
from __future__ import annotations

import asyncio
import types
from unittest.mock import AsyncMock, MagicMock

import pytest

import totalreclaw.client as client_mod
import totalreclaw.userop as userop
from totalreclaw.client import BatchStoreError, TotalReclaw
from tests.fakes.fake_erc4337 import VirtualClock, World

SA = "0x2c0cf74b2b76110708ca431796367779e3738250"
OLD = "0x" + "a1" * 20
NEW = "0x" + "b2" * 20
MNEMONIC = (
    "abandon abandon abandon abandon abandon abandon abandon abandon "
    "abandon abandon abandon about"
)


class _Billing:
    """Stands in for ``httpx.AsyncClient`` inside ``totalreclaw.client``."""

    address: object = NEW
    status = 200
    fail = False
    calls = 0

    def __init__(self, *a, **kw):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def get(self, url, params=None, headers=None):
        type(self).calls += 1
        if type(self).fail:
            raise RuntimeError("relay down")
        resp = MagicMock()
        resp.status_code = type(self).status
        resp.json.return_value = {"tier": "free", "data_edge_address": type(self).address}
        return resp


@pytest.fixture
def stack(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("TOTALRECLAW_DATA_EDGE_ADDRESS", raising=False)
    w = World()
    VirtualClock(monkeypatch, w)
    a = w.acct(SA)
    a.code_history.append((0, True))
    a.nonce_history.append((0, 5))
    w.allowed_data_edge = NEW
    sent: list[str] = []
    orig = w.relay_rpc

    def spy(method, params):
        if method == "eth_sendUserOperation":
            sent.append(str(params[0]["callData"]).lower())
        return orig(method, params)

    w.relay_rpc = spy
    _Billing.address, _Billing.status, _Billing.fail, _Billing.calls = NEW, 200, False, 0
    monkeypatch.setattr(client_mod, "_httpx", types.SimpleNamespace(AsyncClient=_Billing))
    monkeypatch.setattr(client_mod, "_LAST_DATA_EDGE_REFETCH", None)
    client = TotalReclaw(mnemonic=MNEMONIC, wallet_address=SA)
    client._ensure_registered = AsyncMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._chain_id_resolved = True
    client._chain_id = 100
    client._data_edge_address = OLD
    client._relay._relay_url = "http://relay.test"
    client.recall = AsyncMock(return_value=[])
    client.fetch_recent_facts = AsyncMock(return_value=[])
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: None)
    userop._DATA_EDGE_REFRESHERS.clear()
    yield w, client, sent
    userop._DATA_EDGE_REFRESHERS.clear()


def _fact(text: str) -> dict:
    return {"text": text, "importance": 7, "fact_type": "claim"}


def _addr_in(call_data: str, addr: str) -> bool:
    return addr.lower().removeprefix("0x") in call_data


@pytest.mark.asyncio
async def test_changed_address_retry_lands_on_new_target_and_sticks(stack):
    w, client, sent = stack
    await client.remember("first fact", importance=7)
    assert w.sponsor_targets_rejected == 1
    assert _Billing.calls == 1
    assert len(sent) == 1 and _addr_in(sent[0], NEW) and not _addr_in(sent[0], OLD)
    assert client._data_edge_address == NEW
    # The next write uses the new address at once: no rejection, no re-fetch.
    await client.remember("second fact", importance=7)
    assert w.sponsor_targets_rejected == 1
    assert _Billing.calls == 1
    assert len(sent) == 2 and _addr_in(sent[1], NEW)


@pytest.mark.asyncio
async def test_retry_writes_the_fact_once(stack):
    w, client, sent = stack
    fid = await client.remember("one fact", importance=7)
    assert fid
    w.advance(60)
    assert len(sent) == 1                       # the rejected attempt sent nothing
    assert len(w.executed_payloads) == 1        # one payload on chain, no duplicate


@pytest.mark.asyncio
async def test_same_address_keeps_original_error_no_loop(stack):
    w, client, sent = stack
    _Billing.address = OLD
    with pytest.raises(Exception) as ei:
        await client.remember("a fact", importance=7)
    assert "sponsorship_call_not_allowed" in str(ei.value)
    assert w.sponsor_targets_rejected == 1
    assert _Billing.calls == 1
    assert not sent
    assert client._data_edge_address == OLD


@pytest.mark.asyncio
async def test_env_override_in_use_does_not_refetch_and_hints(stack, monkeypatch):
    w, client, sent = stack
    monkeypatch.setenv("TOTALRECLAW_DATA_EDGE_ADDRESS", OLD)
    client._data_edge_from_env = True           # the address in use came from the env
    with pytest.raises(Exception) as ei:
        await client.remember("a fact", importance=7)
    msg = str(ei.value)
    assert "sponsorship_call_not_allowed" in msg and "TOTALRECLAW_DATA_EDGE_ADDRESS" in msg
    assert _Billing.calls == 0
    assert w.sponsor_targets_rejected == 1 and not sent


@pytest.mark.asyncio
async def test_env_set_but_address_from_billing_still_refetches(stack, monkeypatch):
    w, client, sent = stack
    monkeypatch.setenv("TOTALRECLAW_DATA_EDGE_ADDRESS", OLD)
    assert client._data_edge_from_env is False   # the address in use came from billing
    await client.remember("a fact", importance=7)
    assert _Billing.calls == 1 and client._data_edge_address == NEW
    assert len(sent) == 1 and _addr_in(sent[0], NEW)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["raise", "http500", "bad_address"])
async def test_failed_refetch_keeps_original_error(stack, mode):
    w, client, sent = stack
    if mode == "raise":
        _Billing.fail = True
    elif mode == "http500":
        _Billing.status = 500
    else:
        _Billing.address = "not-an-address"
    with pytest.raises(Exception) as ei:
        await client.remember("a fact", importance=7)
    assert "sponsorship_call_not_allowed" in str(ei.value)
    assert w.sponsor_targets_rejected == 1 and not sent
    assert client._data_edge_address == OLD


@pytest.mark.asyncio
async def test_batch_path_retries_on_new_target(stack):
    w, client, sent = stack
    ids = await client.remember_batch([_fact("batch one"), _fact("batch two")])
    assert len(ids) == 2
    assert w.sponsor_targets_rejected == 1 and _Billing.calls == 1
    assert len(sent) == 1 and _addr_in(sent[0], NEW)
    assert client._data_edge_address == NEW
    assert len(w.executed_payloads) == 2


@pytest.mark.asyncio
async def test_batch_path_same_address_raises_original(stack):
    w, client, sent = stack
    _Billing.address = OLD
    with pytest.raises(BatchStoreError) as ei:
        await client.remember_batch([_fact("batch one")])
    assert "sponsorship_call_not_allowed" in str(ei.value)
    assert not sent


@pytest.mark.asyncio
async def test_refetch_at_most_once_per_60s(stack, monkeypatch):
    w, client, sent = stack
    _Billing.address = OLD
    for _ in range(2):
        with pytest.raises(Exception):
            await client.remember("a fact", importance=7)
    assert _Billing.calls == 1          # the second failure is inside the window
    # Window over: the relay now reports the new address and the write lands.
    _Billing.address = NEW
    t = client_mod._LAST_DATA_EDGE_REFETCH
    monkeypatch.setattr(client_mod.time, "monotonic", lambda: t + 61)
    await client.remember("a fact", importance=7)
    assert _Billing.calls == 2 and client._data_edge_address == NEW


@pytest.mark.asyncio
async def test_concurrent_write_reuses_the_updated_address_without_fetch(stack):
    w, client, sent = stack
    # Another write already fixed the client; this one still used OLD.
    client._data_edge_address = NEW
    assert await client._refresh_data_edge_address(OLD) == NEW
    assert _Billing.calls == 0


@pytest.mark.asyncio
async def test_tombstone_style_batch_call_via_userop_retries(stack):
    """Tombstones and pin/retype writes call ``build_and_send_userop`` with the
    client's address; the same layer retries them."""
    w, client, sent = stack
    await client._ensure_address()
    payload = b"\x01tombstone"
    h = await userop.build_and_send_userop(
        sender=SA, eoa_address=client._eoa_address, eoa_private_key=client._signing_priv_key,
        protobuf_payload=payload, relay_url="http://relay.test", auth_key_hex="ab" * 32,
        wallet_address=SA, chain_id=100, data_edge_address=OLD, fact_ids=["t1"],
    )
    assert h
    assert w.sponsor_targets_rejected == 1
    assert len(sent) == 1 and _addr_in(sent[0], NEW)
    assert client._data_edge_address == NEW


# ---------------------------------------------------------------------------
# review round: structural classification, re-sends, in-flight fetch
# ---------------------------------------------------------------------------


def test_rejection_is_classified_structurally_not_by_text():
    reason = {"code": -32602, "message": "x", "data": {"reason": "sponsorship_call_not_allowed"}}
    assert userop._is_sponsorship_rejection(userop._StageError("m", "sponsor", reason))
    assert userop._is_sponsorship_rejection(userop._StageError("m", "send", reason))
    # the reason in the TEXT only: not a rejection
    assert not userop._is_sponsorship_rejection(
        userop._StageError("sponsorship_call_not_allowed", "sponsor", {"code": -32602, "message": "sponsorship_call_not_allowed"})
    )
    assert not userop._is_sponsorship_rejection(RuntimeError("sponsorship_call_not_allowed"))
    # a maybe-stored error whose text carries the reason is never a rejection
    assert not userop._is_sponsorship_rejection(
        userop.UserOpAmbiguousError("write may be stored: sponsorship_call_not_allowed", fact_ids=["a"], hashes=["0x1"])
    )
    other = {"code": -32500, "message": "AA25", "data": {"reason": "other"}}
    assert not userop._is_sponsorship_rejection(userop._StageError("m", "sponsor", other))


@pytest.mark.asyncio
async def test_ambiguous_error_with_the_reason_in_its_text_never_retries(stack, monkeypatch):
    w, client, sent = stack
    calls = {"n": 0}

    async def fake_once(**kw):
        calls["n"] += 1
        raise userop.UserOpAmbiguousError(
            "A write may have been stored: sponsorship_call_not_allowed", fact_ids=["f"], hashes=["0x" + "11" * 32],
        )

    monkeypatch.setattr(userop, "_submit_userop_once", fake_once)
    with pytest.raises(userop.UserOpAmbiguousError):
        await userop.build_and_send_userop(
            sender=SA, eoa_address=client._eoa_address, eoa_private_key=client._signing_priv_key,
            protobuf_payload=b"x", relay_url="http://relay.test", auth_key_hex="ab" * 32,
            wallet_address=SA, chain_id=100, data_edge_address=OLD, fact_ids=["f"],
        )
    assert calls["n"] == 1 and _Billing.calls == 0


@pytest.mark.asyncio
async def test_resend_of_a_proven_lost_write_recovers_after_a_switch(stack):
    w, client, sent = stack
    await client._ensure_address()

    class Rec:
        kind = "single"
        payloads = [b"\x02lostwrite"]
        fact_ids = ["lost-1"]
        on_lost = None
        resends = 0
        hashes = ["0x" + "22" * 32]

    base = dict(
        sender=SA, eoa_address=client._eoa_address, eoa_private_key=client._signing_priv_key,
        relay_url="http://relay.test", auth_key_hex="ab" * 32, wallet_address=SA, chain_id=100,
        client_id="python-client", session_id=None, data_edge_address=OLD, profile="background",
    )
    await userop._resend_lost([Rec()], base)
    assert w.sponsor_targets_rejected == 1
    assert len(sent) == 1 and _addr_in(sent[0], NEW)
    assert base["data_edge_address"] == NEW and client._data_edge_address == NEW


@pytest.mark.asyncio
async def test_rejection_during_an_in_flight_fetch_awaits_it_and_retries(stack, monkeypatch):
    w, client, sent = stack
    gate = asyncio.Event()
    real_get = _Billing.get

    async def slow_get(self, url, params=None, headers=None):
        await gate.wait()
        return await real_get(self, url, params=params, headers=headers)

    monkeypatch.setattr(_Billing, "get", slow_get)
    t1 = asyncio.ensure_future(client.remember("first", importance=7))
    for _ in range(200):                        # write 1 is rejected and its fetch is waiting
        await asyncio.sleep(0)
        if client._data_edge_refetch is not None:
            break
    assert client._data_edge_refetch is not None and not client._data_edge_refetch.done()
    t2 = asyncio.ensure_future(client.remember("second", importance=7))
    for _ in range(400):                        # write 2 is rejected as well
        await asyncio.sleep(0)
        if w.sponsor_targets_rejected >= 2:
            break
    assert w.sponsor_targets_rejected == 2 and not t2.done()
    gate.set()
    assert await t1 and await t2
    assert _Billing.calls == 1                  # one fetch served both writes
    assert len(sent) == 2 and all(_addr_in(c, NEW) for c in sent)
