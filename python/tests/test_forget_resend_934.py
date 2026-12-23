"""#934: a write that was accepted and then lost is sent again for up to a day.
A forget made in between, also by another process, stops that second send."""
import asyncio  # noqa: F401
import base64
import json

import pytest

from totalreclaw.crypto import encrypt
from totalreclaw.write_gate import ledger_for, record_write

from .test_callers_maybe_stored_646_650 import SA, stack  # noqa: F401

FACT = "User is vegetarian"
CRYSTAL = "User booked a venue. User is vegetarian and told the caterer."


def subgraph(client, monkeypatch, listed):
    key = client._keys.encryption_key
    def row(i, text):
        blob = json.dumps({"id": i, "text": text, "type": "preference", "source": "user", "created_at": "2026-03-01T10:00:00.000Z", "schema_version": "1.0"})
        return {"id": i, "owner": SA, "encryptedBlob": "0x" + base64.b64decode(encrypt(blob, key)).hex(), "encryptedEmbedding": None,
                "createdAt": "1780000000", "timestamp": "1780000000", "isActive": True}
    rows = {i: row(i, t) for i, t in listed.items()}
    async def q(query, variables, chain=None):
        if "ids" in variables:
            return {"data": {"facts": [rows[i] for i in variables["ids"] if i in rows]}}
        return {"data": {"facts": [r for i, r in sorted(rows.items()) if i > variables.get("lastId", "")]}}
    client._relay.query_subgraph = q
    async def ci(*a, **k):
        return True

    monkeypatch.setattr("totalreclaw.confirm_indexed.confirm_indexed", ci)


async def lost_write(w, client, minutes, text):
    led = ledger_for(client); led._clock = w.now; led._next_blob_prune = w.now()
    w.bundle_delay = 10**7
    fid = await client.remember(text, importance=7)
    record_write(client, fid, text, None)  # as the remember tool does
    w.inject_foreign(SA, next(iter(w.ops.values())).nonce, fee_mult=1.5)
    w.bundle_delay = 1; w.advance(minutes * 60)
    return fid


@pytest.mark.asyncio
@pytest.mark.parametrize("minutes", [5, 16, 23 * 60])
@pytest.mark.parametrize("case", ["copy of the target", "the target itself", "forgotten by another process"])
async def test_a_lost_fact_sent_again(stack, monkeypatch, minutes, case):
    w, client, _ = stack
    subgraph(client, monkeypatch, {"t": FACT} if case == "copy of the target" else {})
    fid = await lost_write(w, client, minutes, FACT)
    before = len(w.executed_payloads)
    if case == "forgotten by another process":
        assert client.forget_ledger.record("other", FACT); res = {}
    else:
        res = await client.complete_forget("t" if case == "copy of the target" else fid)
    w.advance(60)
    try:
        await client.remember("User parks a van", importance=7)  # any later write
    except Exception:
        pass
    w.advance(120)
    came = [p for p in w.executed_payloads[before:] if fid.encode() in p and len(p) > 400]
    assert not came


@pytest.mark.asyncio
@pytest.mark.parametrize("minutes", [5, 16])
async def test_a_lost_summary_is_not_sent_again_uncleaned(stack, minutes, monkeypatch):
    w, client, _ = stack
    led = ledger_for(client)
    led._clock = w.now
    led._next_blob_prune = w.now()
    key = client._keys.encryption_key
    blob = json.dumps({"id": "t", "text": FACT, "type": "preference", "source": "user", "created_at": "2026-03-01T10:00:00.000Z", "schema_version": "1.0"})
    hexed = "0x" + base64.b64decode(encrypt(blob, key)).hex()
    async def q(query, variables, chain=None):
        row = {"id": "t", "owner": SA, "encryptedBlob": hexed, "encryptedEmbedding": None, "createdAt": "1780000000", "timestamp": "1780000000", "isActive": True}
        if "ids" in variables:
            return {"data": {"facts": [row] if "t" in variables["ids"] else []}}
        return {"data": {"facts": [row] if variables["lastId"] < "t" else []}}
    client._relay.query_subgraph = q
    async def ci(*a, **k):
        return True

    monkeypatch.setattr("totalreclaw.confirm_indexed.confirm_indexed", ci)
    # the Crystal: accepted, never mined, its nonce goes to another op
    w.bundle_delay = 10**7
    cid = await client.remember(CRYSTAL, importance=7, fact_type="summary", provenance="derived", extra_metadata={"subtype": "session_crystal", "session_id": "s"})
    op = next(iter(w.ops.values()))
    w.inject_foreign(SA, op.nonce, fee_mult=1.5)
    w.bundle_delay = 1
    w.advance(minutes * 60)
    before = len(w.executed_payloads)
    res = await client.complete_forget("t")
    w.advance(120)
    sent = w.executed_payloads[before:]
    again = [p for p in sent if cid.encode() in p and len(p) > 400]
    assert not again, res
