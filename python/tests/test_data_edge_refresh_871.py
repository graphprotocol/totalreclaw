"""internal#871: a running client re-reads the DataEdge address after the relay
rejects a write at the sponsor stage (``sponsorship_call_not_allowed``).

The real ``TotalReclaw`` client and the real userop layer run on the fake
ERC-4337 world (``tests/fakes/fake_erc4337.py``); billing is a small stub.
"""
from __future__ import annotations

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
    return w, client, sent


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
async def test_env_override_does_not_refetch_and_hints(stack, monkeypatch):
    w, client, sent = stack
    monkeypatch.setenv("TOTALRECLAW_DATA_EDGE_ADDRESS", OLD)
    with pytest.raises(Exception) as ei:
        await client.remember("a fact", importance=7)
    msg = str(ei.value)
    assert "sponsorship_call_not_allowed" in msg and "TOTALRECLAW_DATA_EDGE_ADDRESS" in msg
    assert _Billing.calls == 0
    assert w.sponsor_targets_rejected == 1 and not sent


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
