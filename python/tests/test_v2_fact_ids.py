"""Every flow that names a fact by id, on a V1-shaped and a V2-shaped subgraph.

V1 keys a fact by the payload id, V2 by ``<sender>:<payload id>``. A client
cannot know which one the relay uses, and the relay can switch in the middle of
a session. Raw subgraph ids stay inside query code: everything a client stores,
compares, returns or writes is the payload id.
"""
from __future__ import annotations

import base64
import dataclasses
import hashlib
import json
import os
import re
from pathlib import Path
from unittest.mock import patch

import pytest

from .fakes.fake_dataedge import FakeDataEdge, composite_id
from totalreclaw import client as client_mod
from totalreclaw import confirm_indexed as ci
from totalreclaw import forget_guard, operations, pin_confirm, retype_setscope, tuning_loop
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.client import TotalReclaw
from totalreclaw.crypto import decrypt
from totalreclaw.hermes import tools
from totalreclaw.hermes.state import PluginState
from totalreclaw.pii import note_turn_completed
from totalreclaw.write_gate import ledger_for, view_cache_for

MNEMONIC = "abandon " * 11 + "about"
SA = "0x2c0cf74b2b76110708ca431796367779e3738250"
SA_CHECKSUM = "0x2C0CF74b2b76110708cA431796367779e3738250"
OTHER = "0x" + "77" * 20
UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")

WORLDS = ("v1", "v2")
FORMS = {
    "bare": lambda fid: fid,
    "composite": lambda fid: f"{SA}:{fid}",
    "checksum": lambda fid: f"{SA_CHECKSUM}:{fid}",
    "upper": lambda fid: f"0X{SA[2:].upper()}:{fid}",
}
FOREIGN = {
    "foreign": lambda fid: f"{OTHER}:{fid}",
    "foreign-upper": lambda fid: f"0X{OTHER[2:].upper()}:{fid}",
}


def fake_embedding(text: str, **_) -> list[float]:
    out: list[float] = []
    for i in range(80):
        digest = hashlib.sha256(f"{i}:{text}".encode()).digest()
        out.extend((b - 127.5) / 127.5 for b in digest[:8])
    return out


@pytest.fixture(params=WORLDS)
def edge(request):
    return FakeDataEdge(request.param)


@pytest.fixture(params=sorted(FORMS))
def form(request):
    return FORMS[request.param]


@pytest.fixture
def client(edge, tmp_path, monkeypatch):
    return make_client(edge, tmp_path, monkeypatch)


def make_client(edge, tmp_path, monkeypatch) -> TotalReclaw:
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    monkeypatch.setattr(operations, "build_and_send_userop", edge.send)
    monkeypatch.setattr(operations, "build_and_send_userop_batch", edge.send_batch)
    monkeypatch.setattr(retype_setscope, "build_and_send_userop_batch", edge.send_batch)
    monkeypatch.setattr("totalreclaw.forget_op.build_and_send_userop_batch", edge.send_batch)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", fake_embedding)
    monkeypatch.setattr(operations, "get_embedding", fake_embedding)
    monkeypatch.setattr(retype_setscope, "get_embedding", fake_embedding)
    monkeypatch.setattr(ci, "_default_poll_ms", lambda: 5)
    monkeypatch.setattr(ci, "_default_timeout_ms", lambda: 40)
    c = TotalReclaw(recovery_phrase=MNEMONIC, wallet_address=SA_CHECKSUM)
    c._registered = True
    c._chain_id_resolved = True
    c._chain_id = 100
    c._relay.query_subgraph = edge.query
    return c


def hermes_state(c: TotalReclaw) -> PluginState:
    with patch.dict(os.environ, {}, clear=False), patch.object(Path, "exists", return_value=False):
        state = PluginState()
    state._client = c
    return state


async def store(c: TotalReclaw, text: str, *, pinned: bool = False) -> str:
    fid = await c.remember(text, embedding=fake_embedding(text))
    if pinned:
        fid = (await c.pin_fact(fid))["new_fact_id"]
    return fid


def blob(edge: FakeDataEdge, c: TotalReclaw, fid: str, version=None) -> dict:
    raw = edge.row(SA, fid, version)["encryptedBlob"][2:]
    return json.loads(decrypt(base64.b64encode(bytes.fromhex(raw)).decode(), c.keys.encryption_key))


def switch(edge: FakeDataEdge, *, write: str = "v2") -> None:
    """The relay moves from V1 to V2; a client with cached billing may still
    write to V1 for a while."""
    edge.read, edge.write = "v2", write


# -- pin state and the pin guard ---------------------------------------------


async def test_pin_status(edge, client, form):
    pinned = await store(client, "Lives in Porto", pinned=True)
    plain = await store(client, "Likes tea")
    assert await client.get_fact_pin_status(form(pinned)) is True
    assert await client.get_fact_pin_status(form(plain)) is False
    assert await client.get_fact_state(form(pinned)) == {"active": True, "pinned": True}


async def test_pin_status_owner_casing(edge, client, form):
    fid = await store(client, "Lives in Porto", pinned=True)
    for owner in (SA, SA_CHECKSUM, "0X" + SA[2:].upper()):
        assert await operations.get_fact_pin_status(form(fid), client.keys, owner, client.relay) is True


async def test_missing_fact_pin_state_is_unknown_not_unpinned(edge, client, form):
    with pytest.raises(Exception):
        await client.get_fact_pin_status(form("00000000-0000-4000-8000-000000000000"))


async def test_inactive_fact_is_not_pinned(edge, client, form):
    fid = await store(client, "Lives in Porto", pinned=True)
    await client.forget(fid)
    assert await client.get_fact_pin_status(form(fid)) is False


def auto_extract(state, facts):
    from totalreclaw.agent.lifecycle import auto_extract as run

    async def scripted(*_a, **_k):
        return facts

    async def passthrough(fs, *_a, **_k):
        return fs

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=scripted), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough):
        state.add_message("user", "Actually, about where I live...")
        state.add_message("assistant", "Noted.")
        return run(state)


def action(kind: str, fact_id: str, text: str = "Lives in Faro now") -> ExtractedFact:
    return ExtractedFact(text=text, type="claim", importance=8, action=kind,
                         existing_fact_id=fact_id, source="user")


def run(coro):
    from totalreclaw.agent.loop_runner import run_sync

    return run_sync(coro)


@pytest.mark.parametrize("kind", ["UPDATE", "DELETE"])
def test_auto_extraction_never_tombstones_a_pinned_fact(edge, client, form, kind):
    fid = run(store(client, "Lives in Porto", pinned=True))
    before = list(edge.tombstoned)
    auto_extract(hermes_state(client), [action(kind, form(fid))])
    assert edge.tombstoned == before
    assert edge.row(SA, fid)["isActive"]


@pytest.mark.parametrize("kind", ["UPDATE", "DELETE"])
def test_auto_extraction_tombstones_an_unpinned_fact(edge, client, form, kind):
    fid = run(store(client, "Lives in Porto"))
    auto_extract(hermes_state(client), [action(kind, form(fid))])
    assert edge.tombstoned == [fid]
    assert not edge.row(SA, fid)["isActive"]


@pytest.mark.parametrize("kind, stored", [("UPDATE", ["Lives in Faro now"]), ("DELETE", [])])
@pytest.mark.parametrize("make", [*FORMS.values(), *FOREIGN.values()])
def test_auto_extraction_on_a_missing_or_foreign_fact_fails_closed(edge, client, make, kind, stored):
    missing = "00000000-0000-4000-8000-000000000000"
    assert auto_extract(hermes_state(client), [action(kind, make(missing))]) == stored
    assert edge.tombstoned == []


async def test_pin_guard_treats_two_forms_as_one_fact(edge, client):
    from totalreclaw.agent.pin_guard import apply_pin_guard

    fid = await store(client, "Likes tea")
    calls = []
    real = client.get_fact_pin_status

    async def spy(fact_id):
        calls.append(fact_id)
        return await real(fact_id)

    client.get_fact_pin_status = spy
    kept = await apply_pin_guard([action("UPDATE", make(fid)) for make in FORMS.values()], client)
    assert [f.existing_fact_id for f in kept] == [fid] * len(FORMS)
    assert calls == [fid]


async def test_pin_guard_leaves_the_input_facts_alone(edge, client):
    from totalreclaw.agent.pin_guard import apply_pin_guard

    fid = await store(client, "Likes tea")
    fact = action("UPDATE", f"{SA}:{fid}")
    before = dataclasses.replace(fact)
    facts = [fact]
    await apply_pin_guard(facts, client)
    assert facts[0] is fact and fact == before


# -- forget ------------------------------------------------------------------


async def test_forget(edge, client, form):
    fid = await store(client, "User is vegetarian")
    result = await client.forget(form(fid), suppress_reextraction=True)
    assert result["success"] is True and result["fact_id"] == fid
    assert "partial" not in result
    assert edge.tombstoned == [fid]
    assert not edge.row(SA, fid)["isActive"]
    assert edge.active_ids() == set()
    assert [(e["id"], e["text"]) for e in client.forget_ledger.entries()] == [(fid, "User is vegetarian")]


async def test_forget_is_not_confirmed_by_a_missing_row(edge, client, form):
    edge.indexing = False
    fid = await store(client, "Likes tea")
    result = await client.forget(form(fid))
    assert result["success"] is True
    assert result.get("partial") is True


@pytest.mark.parametrize("expect", ["active", "inactive"])
async def test_confirm_never_resolves_on_a_missing_row(edge, client, form, expect):
    fid = "00000000-0000-4000-8000-000000000000"
    assert await ci.confirm_indexed(form(fid), client.relay, owner=SA, expect=expect) is False


async def test_confirm_resolves_in_both_directions(edge, client, form):
    fid = await store(client, "Likes tea")

    async def confirm(expect):
        return await ci.confirm_indexed(form(fid), client.relay, owner=SA_CHECKSUM, expect=expect)

    assert (await confirm("active"), await confirm("inactive")) == (True, False)
    await client.forget(fid)
    assert (await confirm("active"), await confirm("inactive")) == (False, True)


async def test_confirm_keeps_polling_over_an_error_body(edge, client):
    fid = await store(client, "Likes tea")
    real, n = edge.query, 0

    async def flaky(gql, variables, chain=None):
        nonlocal n
        n += 1
        return {"errors": [{"message": "x"}]} if n == 1 else await real(gql, variables)

    client.relay.query_subgraph = flaky
    assert await ci.confirm_indexed(fid, client.relay, owner=SA, expect="inactive") is False
    assert n > 1


@pytest.mark.parametrize("name", sorted(FOREIGN))
async def test_confirm_refuses_another_accounts_id(edge, client, name):
    with pytest.raises(ValueError, match="another account"):
        await ci.confirm_indexed(FOREIGN[name]("x"), client.relay, owner=SA)


async def test_confirm_needs_the_owner(client):
    with pytest.raises(TypeError):
        await ci.confirm_indexed("x", client.relay)


async def test_v1_precedence_the_bare_row_is_the_fact(tmp_path, monkeypatch):
    """A client without this fix can have written a composite id on V1."""
    edge = FakeDataEdge("v1")
    c = make_client(edge, tmp_path, monkeypatch)
    fid = await store(c, "Lives in Porto", pinned=True)
    edge.facts["v1"][f"{SA}:{fid}"] = {**edge.row(SA, fid), "id": f"{SA}:{fid}", "isActive": False}
    assert await c.get_fact_pin_status(f"{SA}:{fid}") is True
    assert await ci.confirm_indexed(fid, c.relay, owner=SA, expect="inactive") is False
    edge.facts["v1"][f"{SA}:{fid}"]["isActive"] = True
    assert [f["id"] for f in await c.export_all()] == [fid]
    assert [r.id for r in await c.recall("Lives in Porto")] == [fid]
    assert [f["id"] for f in await c.fetch_recent_facts()] == [fid]


@pytest.mark.parametrize("order", [1, -1])
def test_by_payload_id_prefers_the_bare_row(order):
    from totalreclaw.fact_ids import by_payload_id

    rows = [{"id": "x", "n": 1}, {"id": f"{SA}:x", "n": 2}][::order]
    assert by_payload_id(SA, rows) == {"x": {"id": "x", "n": 1}}


async def test_a_failed_confirm_is_not_a_confirmation(edge, client, monkeypatch):
    fid = await store(client, "Likes tea")

    async def boom(*_a, **_k):
        raise RuntimeError("x")

    monkeypatch.setattr(ci, "confirm_indexed", boom)
    result = await client.forget(fid)
    assert result["success"] is True and result["partial"] is True


async def test_surrounding_whitespace_is_ignored(edge, client, form):
    fid = await store(client, "Likes tea")
    assert (await client.forget(f" {form(fid)}\n"))["fact_id"] == fid
    assert edge.tombstoned == [fid]


# -- pin, unpin, retype, set_scope -------------------------------------------

REWRITES = {
    "pin": (False, lambda c, i: c.pin_fact(i), {"pin_status": "pinned"}),
    "unpin": (True, lambda c, i: c.unpin_fact(i), {"pin_status": "unpinned"}),
    "retype": (True, lambda c, i: c.retype(i, "preference"), {"type": "preference", "pin_status": "pinned"}),
    "set_scope": (True, lambda c, i: c.set_scope(i, "health"), {"scope": "health", "pin_status": "pinned"}),
}


@pytest.mark.parametrize("op", sorted(REWRITES))
async def test_rewrite(edge, client, form, op):
    pinned, call, expected = REWRITES[op]
    fid = await store(client, "Lives in Porto", pinned=pinned)
    ledger_for(client).record(fid, "Lives in Porto", None, pinned=pinned)
    view_cache_for(client).update([{"id": fid, "text": "Lives in Porto", "embedding": [0.1] * 4}])
    result = await call(client, form(fid))
    new = result["new_fact_id"]
    assert result["success"] is True and result["fact_id"] == fid and "partial" not in result
    assert edge.tombstoned[-1] == fid
    assert edge.active_ids() == ({new} if edge.read == "v1" else {composite_id(SA, new)})
    written = blob(edge, client, new)
    assert written["superseded_by"] == fid
    assert {k: written.get(k) for k in expected} == expected
    assert [e["id"] for e in ledger_for(client).candidates()] == [new]
    assert fid in ledger_for(client).forgotten_ids()
    assert [e["id"] for e in view_cache_for(client).candidates()] == [new]


async def test_pin_is_idempotent(edge, client, form):
    fid = await store(client, "Lives in Porto", pinned=True)
    n = len(edge.payload_ids)
    result = await client.pin_fact(form(fid))
    assert result["idempotent"] is True and result["fact_id"] == fid
    assert len(edge.payload_ids) == n


@pytest.mark.parametrize("op", sorted(REWRITES))
async def test_rewrite_of_a_missing_fact_writes_nothing(edge, client, form, op):
    missing = form("00000000-0000-4000-8000-000000000000")
    try:
        result = await REWRITES[op][1](client, missing)
    except ValueError:
        result = {"success": False}
    assert result["success"] is False
    assert edge.payload_ids == []


CALLS = {
    "forget": lambda c, i: c.forget(i, suppress_reextraction=True),
    **{op: call for op, (_, call, _) in REWRITES.items()},
}


@pytest.mark.parametrize("make", FOREIGN.values(), ids=FOREIGN)
@pytest.mark.parametrize("op", sorted(CALLS))
async def test_another_accounts_id_is_refused_before_any_write(edge, client, op, make):
    fid = await store(client, "Lives in Porto")
    n = len(edge.payload_ids)
    ledger = list(ledger_for(client).candidates())
    try:
        result = await CALLS[op](client, make(fid))
    except ValueError as e:
        assert "another account" in str(e)
        result = {"success": False}
    assert not result["success"]
    assert len(edge.payload_ids) == n
    assert ledger_for(client).candidates() == ledger
    assert ledger_for(client).forgotten_ids() == set()
    assert client.forget_ledger.entries() == []


@pytest.mark.parametrize("bad", ["", "   ", f"{SA}:", f"0X{SA[2:].upper()}:"])
@pytest.mark.parametrize("op", sorted(CALLS))
async def test_empty_id_is_refused_before_any_write(edge, client, op, bad):
    with pytest.raises(ValueError):
        result = await CALLS[op](client, bad)
        assert not result["success"]
        raise ValueError
    assert edge.payload_ids == []


async def test_the_owner_is_the_sender_not_the_eoa(edge, client):
    """``forget_fact`` sends from ``sender or owner``: V2 keys by that."""
    fid = await store(client, "Likes tea")
    with pytest.raises(ValueError, match="another account"):
        await operations.forget_fact(
            f"{client.eoa_address}:{fid}", client.eoa_address, client.relay,
            eoa_private_key=client._signing_priv_key, eoa_address=client.eoa_address, sender=SA,
        )
    assert edge.tombstoned == []
    result = await operations.forget_fact(
        f"{SA}:{fid}", client.eoa_address, client.relay,
        eoa_private_key=client._signing_priv_key, eoa_address=client.eoa_address, sender=SA,
    )
    assert result and edge.tombstoned == [fid]
    if edge.read == "v2":  # V1 takes the owner from the payload (here the EOA)
        assert "partial" not in result


@pytest.mark.parametrize("op", ["pin", "retype"])
async def test_a_rewrite_looks_the_fact_up_by_its_sender(edge, client, op):
    fid = await store(client, "Likes tea")
    kw = dict(keys=client.keys, owner=client.eoa_address, relay=client.relay,
              eoa_private_key=client._signing_priv_key, eoa_address=client.eoa_address, sender=SA)
    rewrite = {
        "pin": lambda i: operations.pin_fact(i, **kw),
        "retype": lambda i: retype_setscope.execute_retype(i, "preference", **kw),
    }[op]
    result = await rewrite(f"{SA}:{fid}")
    assert result["success"] is True and edge.tombstoned == [fid]
    if edge.read == "v2":  # V1 takes the owner from the payload (here the EOA)
        assert "partial" not in result


# -- reads: recall, export, recent facts, gate and dedup -----------------------


async def test_every_read_returns_payload_ids(edge, client):
    a, b = await store(client, "Lives in Porto"), await store(client, "Likes green tea")
    emb = fake_embedding("Likes green tea")
    assert {r.id for r in await client.recall("Where does the user live? Porto tea")} == {a, b}
    assert {r.id for r in await client.recall("Likes green tea", query_embedding=emb)} == {a, b}
    assert {f["id"] for f in await client.export_all()} == {a, b}
    assert {f["id"] for f in await client.fetch_recent_facts()} == {a, b}


async def test_recall_merges_index_hits_with_the_broadened_rows(edge, client, monkeypatch):
    """Both query kinds return the same fact; it must be one candidate."""
    fid = await store(client, "Lives in Porto")
    broadened = {"n": 0}
    real = edge.query

    async def count(gql, variables, chain=None):
        broadened["n"] += "BroadenedSearch" in gql
        return await real(gql, variables)

    client.relay.query_subgraph = count
    assert [r.id for r in await client.recall("Porto")] == [fid]
    assert broadened["n"] == 1


async def test_recall_fetches_hits_by_raw_id(edge, client):
    """A hit outside the broadened page is fetched by the subgraph's own id."""
    old = await store(client, "Lives in Porto")
    for i in range(3):
        await store(client, f"Filler number {i}")
    got = await client.recall("Porto", max_candidates=1)
    assert old in {r.id for r in got}


async def test_a_forget_by_recalled_id_reaches_the_write_gate(edge, client):
    state = hermes_state(client)
    first = json.loads(await tools.remember({"text": "Lives in Porto", "force": True}, state))
    recalled = (await client.recall("Lives in Porto"))[0].id
    assert recalled == first["fact_id"]
    edge.indexing = False  # the tombstone is not indexed yet
    assert json.loads(await tools.forget({"fact_id": recalled}, state))["deleted"] is True
    assert ledger_for(client).candidates() == []
    again = json.loads(await tools.remember({"text": "Lives in Porto", "force": True}, state))
    assert again.get("stored") is True or "restates" in str(again.get("confirmation_required"))


async def test_dedup_context_lists_a_fact_once(edge, client):
    from totalreclaw.write_gate import fetch_topical_candidates, merge_candidates, record_write

    fid = await store(client, "Lives in Porto")
    emb = fake_embedding("Lives in Porto")
    record_write(client, fid, "Lives in Porto", emb)
    topical = await fetch_topical_candidates(client, "Lives in Porto", emb)
    assert [c["id"] for c in merge_candidates(client, topical)] == [fid]
    assert merge_candidates(client, topical, exclude_ids=[fid]) == []


async def test_logs_carry_no_composite_id(edge, client, caplog):
    fid = await store(client, "Lives in Porto")
    edge.row(SA, fid)["encryptedBlob"] = "0x" + "ab" * 60
    with caplog.at_level("DEBUG"):
        await client.recall("Porto")
        await client.fetch_recent_facts()
        await client.forget(f"{SA}:{fid}", suppress_reextraction=True)
    assert fid in caplog.text
    assert f"{SA}:" not in caplog.text


# -- Hermes tools --------------------------------------------------------------


async def test_tool_forget(edge, client, form):
    state = hermes_state(client)
    fid = await store(client, "Likes tea")
    out = json.loads(await tools.forget({"fact_id": form(fid)}, state))
    assert out["deleted"] is True and out["fact_id"] == fid and "partial" not in out


async def test_tool_forget_says_when_it_is_not_confirmed(edge, client, form):
    state = hermes_state(client)
    fid = await store(client, "Likes tea")
    edge.indexing = False
    out = json.loads(await tools.forget({"fact_id": form(fid)}, state))
    assert out["deleted"] is True and out["partial"] is True


async def test_tool_forget_of_a_just_stored_fact(edge, client, form):
    """Not indexed yet, but this process wrote it: its pin state is known."""
    state = hermes_state(client)
    edge.indexing = False
    fid = json.loads(await tools.remember({"text": "Likes tea", "force": True}, state))["fact_id"]
    out = json.loads(await tools.forget({"fact_id": form(fid)}, state))
    assert out["deleted"] is True
    assert edge.tombstoned == [fid]


@pytest.mark.parametrize("act", ["unpin", "retype", "set_scope"])
async def test_only_forget_trusts_the_write_ledger(edge, client, act):
    ledger_for(client).record("x", "Likes tea", None)
    with pytest.raises(LookupError):
        await pin_confirm.pinned_change_notice(client, act, "x", {}, {})
    assert await pin_confirm.pinned_change_notice(client, "forget", "x", {}, {}) is None


async def test_tool_forget_of_a_just_pinned_fact_asks(edge, client, form):
    state = hermes_state(client)
    fid = json.loads(await tools.remember({"text": "Likes tea", "force": True}, state))["fact_id"]
    edge.indexing = False
    new = json.loads(await tools.pin({"fact_id": fid}, state))["new_fact_id"]
    n = len(edge.tombstoned)
    out = json.loads(await tools.forget({"fact_id": form(new)}, state))
    assert out["deleted"] is False and out["confirmation_required"] == "pinned_forget"
    assert len(edge.tombstoned) == n


TOOL_CALLS = {
    "forget": lambda i, s, **a: tools.forget({"fact_id": i, **a}, s),
    "unpin": lambda i, s, **a: tools.unpin({"fact_id": i, **a}, s),
    "retype": lambda i, s, **a: tools.retype({"fact_id": i, "new_type": "preference", **a}, s),
    "set_scope": lambda i, s, **a: tools.set_scope({"fact_id": i, "new_scope": "health", **a}, s),
    "pin": lambda i, s, **a: tools.pin({"fact_id": i, **a}, s),
    "replace": lambda i, s, **a: tools.remember({"text": "Lives in Faro", "replaces": i, "force": True, **a}, s),
}


@pytest.mark.parametrize("make", [*FORMS.values(), *FOREIGN.values()])
@pytest.mark.parametrize("op", sorted(TOOL_CALLS))
async def test_tool_on_a_missing_or_foreign_fact_changes_nothing(edge, client, op, make):
    state = hermes_state(client)
    out = json.loads(await TOOL_CALLS[op](make("00000000-0000-4000-8000-000000000000"), state))
    assert out.get("error")
    assert edge.payload_ids == []


@pytest.mark.parametrize("op", sorted(set(TOOL_CALLS) - {"pin"}))
async def test_confirmation_token_works_across_forms(edge, client, form, op):
    pin_confirm.confirmations.__init__()
    state = hermes_state(client)
    fid = await store(client, "Lives in Porto", pinned=True)
    first = json.loads(await TOOL_CALLS[op](fid, state))
    assert first["confirmation_required"] == f"pinned_{op}" and first["fact_id"] == fid
    note_turn_completed()
    out = json.loads(await TOOL_CALLS[op](form(fid), state, confirm_token=first["confirm_token"]))
    assert "confirmation_required" not in out and "error" not in out
    assert edge.tombstoned[-1] == fid
    assert not edge.row(SA, fid)["isActive"]


async def test_tool_replaces(edge, client, form):
    state = hermes_state(client)
    fid = json.loads(await tools.remember({"text": "Lives in Porto", "force": True}, state))["fact_id"]
    # Same text: only the exclusion of the replaced fact lets the gate store it.
    out = json.loads(await tools.remember({"text": "Lives in Porto", "replaces": form(fid)}, state))
    assert out["stored"] is True and out["replaced_fact_id"] == fid
    assert edge.tombstoned == [fid]


async def test_tool_recall_returns_payload_ids(edge, client):
    state = hermes_state(client)
    fid = await store(client, "Lives in Porto")
    out = json.loads(await tools.recall({"query": "Porto"}, state))
    assert [m["id"] for m in out["memories"]] == [fid]


# -- persisted ids written by a client from before this change -----------------


async def test_forget_ledger_reads_composite_entries(edge, client, form):
    fid = await store(client, "User is vegetarian")
    old = forget_guard.ForgetLedger.for_owner(client.eoa_address, client.keys.encryption_key)
    old.record(form(fid), "User is vegetarian", fake_embedding("User is vegetarian"))
    assert [e["id"] for e in client.forget_ledger.entries()] == [fid]
    await client.forget(fid, suppress_reextraction=True)
    assert [e["id"] for e in client.forget_ledger.entries()] == [fid]


async def test_forget_ledger_read_before_the_account_is_known(edge, client):
    old = forget_guard.ForgetLedger.for_owner(client.eoa_address, client.keys.encryption_key)
    old.record(f"{SA}:x", "User is vegetarian")
    account, client._wallet_address = client._wallet_address, None
    assert [e["id"] for e in client.forget_ledger.entries()] == [f"{SA}:x"]
    client._wallet_address = account
    assert [e["id"] for e in client.forget_ledger.entries()] == ["x"]


async def test_forget_ledger_keeps_foreign_and_odd_ids(edge, client):
    old = forget_guard.ForgetLedger.for_owner(client.eoa_address, client.keys.encryption_key)
    for odd in (f"{OTHER}:x", f"{SA}:", f"{SA}:{OTHER}:x"):
        old.record(odd, f"text {odd}")
    assert [e["id"] for e in client.forget_ledger.entries()] == [f"{OTHER}:x", f"{SA}:", f"{SA}:{OTHER}:x"]


@pytest.mark.parametrize("logged", sorted(FORMS))
async def test_pin_feedback_matches_the_decision_log_in_any_form(edge, client, form, logged, tmp_path):
    fid = await store(client, "Lives in Porto")
    comp = {"confidence": 0.8, "corroboration": 1.0, "recency": 0.5, "validation": 0.7, "weighted_total": 0.8}
    tuning_loop.decisions_log_path().write_text(json.dumps({
        "ts": 1, "entity_id": "e", "new_claim_id": FORMS[logged]("winner"),
        "existing_claim_id": FORMS[logged](fid), "similarity": 0.5, "action": "supersede_existing",
        "winner_components": comp, "loser_components": comp,
    }) + "\n")
    await client.pin_fact(form(fid))
    entry = json.loads(tuning_loop.feedback_log_path().read_text())
    assert (entry["claim_a_id"], entry["claim_b_id"]) == (fid, "winner")


# -- the switch in the middle of a session --------------------------------------


@pytest.fixture(params=WORLDS, ids=lambda w: f"still-writing-{w}" if w == "v1" else "writing-v2")
def switched(request, tmp_path, monkeypatch):
    edge = FakeDataEdge("v1")
    c = make_client(edge, tmp_path, monkeypatch)
    plain, pinned = run(store(c, "Likes tea")), run(store(c, "Lives in Porto", pinned=True))
    before = edge.active_ids("v1")
    assert before == {plain, pinned}
    n = len(edge.tombstoned)
    switch(edge, write=request.param)
    yield edge, c, plain, pinned
    assert edge.active_ids("v1") >= before, "a fact was destroyed because the new view misses it"
    assert len(edge.tombstoned) == n


@pytest.mark.parametrize("kind", ["UPDATE", "DELETE"])
def test_switch_auto_extraction(switched, kind, form):
    _, c, plain, pinned = switched
    state = hermes_state(c)
    auto_extract(state, [action(kind, form(plain), "Likes coffee"), action(kind, form(pinned))])


@pytest.mark.parametrize("op", sorted(TOOL_CALLS))
def test_switch_tools(switched, form, op):
    _, c, plain, pinned = switched
    state = hermes_state(c)
    for fid in (plain, pinned):
        out = json.loads(run(TOOL_CALLS[op](form(fid), state)))
        assert out.get("error"), out


def test_switch_reads_just_miss(switched):
    _, c, plain, pinned = switched
    assert run(c.recall("Likes tea")) == []
    assert run(c.export_all()) == []
    for fid in (plain, pinned):
        with pytest.raises(LookupError):
            run(c.get_fact_pin_status(fid))
        assert run(c.get_fact_state(fid)) == {"active": False, "pinned": False}


# -- recrystallize ---------------------------------------------------------------


async def seed_vault(c: TotalReclaw) -> list[str]:
    ids = []
    for i in range(2):
        text = f"Project Alpha detail {i}"
        ids.append(await c.remember(text, embedding=fake_embedding("Project Alpha"),
                                    extra_metadata={"session_id": "giant"}))
    ids.append(await c.remember("Mixed crystal", embedding=fake_embedding("Mixed crystal"),
                                fact_type="summary",
                                extra_metadata={"session_id": "giant", "subtype": "session_crystal"}))
    return ids


async def rec_plan(c: TotalReclaw):
    from totalreclaw.crystals import recrystallize as rec

    return await rec.plan_recrystallize(c, gap_seconds=10**9)


async def rec_run(c, plan, checkpoint=None):
    from totalreclaw.crystals import recrystallize as rec

    return await rec.execute_recrystallize(
        c, plan, write_side_fix_confirmed=True, confirm=True, checkpoint=checkpoint,
    )


@pytest.fixture
def rec_dir(tmp_path, monkeypatch):
    from totalreclaw.crystals import recrystallize as rec

    monkeypatch.setattr(rec, "RECRYSTALLIZE_STATE_DIR", tmp_path / "rec")
    monkeypatch.setattr(rec, "_EXECUTE_ENABLED", True)  # switched off (#1068)
    return rec


async def test_recrystallize(edge, client, rec_dir):
    old = await seed_vault(client)
    cp = await rec_run(client, await rec_plan(client))
    assert cp.status == "completed"
    assert sorted(edge.tombstoned) == sorted(old)
    assert all(UUID.match(i) for i in edge.payload_ids)
    (session,) = [s for k, s in cp.sessions.items() if k != rec_dir._OLD_CRYSTALS_KEY]
    assert sorted(session.old_fact_ids) == sorted(old[:2])
    assert len(edge.active_ids()) == 3  # two facts and the fresh Crystal


async def test_recrystallize_stops_when_the_new_facts_are_not_indexed(edge, client, rec_dir):
    old = await seed_vault(client)
    plan = await rec_plan(client)
    edge.indexing = False
    with pytest.raises(RuntimeError):
        await rec_run(client, plan)
    assert edge.tombstoned == []
    cp = rec_dir.RecrystallizeCheckpoint.load(client.wallet_address)
    assert cp.status == "failed"
    n = len(edge.payload_ids)
    edge.indexing = True
    edge.index()
    cp = await rec_run(client, plan, cp)  # resume: nothing is written twice
    assert cp.status == "completed"
    assert sorted(edge.tombstoned) == sorted(old)
    assert len(edge.payload_ids) == n + len(old)


async def test_recrystallize_needs_every_new_fact_not_only_the_last(edge, client, rec_dir):
    await seed_vault(client)
    plan = await rec_plan(client)
    real = client.remember_batch

    async def drop_first(facts, source="python-client"):
        ids = await real(facts, source=source)
        del edge.facts[edge.read][ids[0] if edge.read == "v1" else composite_id(SA, ids[0])]
        return ids

    client.remember_batch = drop_first
    with pytest.raises(RuntimeError):
        await rec_run(client, plan)
    assert edge.tombstoned == []


async def test_recrystallize_stops_when_a_fact_has_no_replacement(edge, client, rec_dir):
    await seed_vault(client)
    plan = await rec_plan(client)
    real = client.remember_batch

    async def short(facts, source="python-client"):
        return (await real(facts[:1], source=source)) + [None] * (len(facts) - 1)

    client.remember_batch = short
    with pytest.raises(RuntimeError, match="not stored"):
        await rec_run(client, plan)
    assert edge.tombstoned == []
    client.remember_batch = real  # the resume writes only the missing fact
    cp = rec_dir.RecrystallizeCheckpoint.load(client.wallet_address)
    assert (await rec_run(client, plan, cp)).status == "completed"
    assert len(edge.payload_ids) == 3 + 2 + 1 + 3  # seed, facts, Crystal, tombstones


@pytest.mark.parametrize("crystal", [False, True])
async def test_recrystallize_refuses_a_short_checkpoint(edge, client, rec_dir, crystal):
    """A checkpoint of an older version can say "written" with a fact missing;
    the Crystal's id must not stand in for it."""
    old = await seed_vault(client)
    plan = await rec_plan(client)
    new = [await store(client, f"New {i}") for i in range(1 + crystal)]
    cp = rec_dir.RecrystallizeCheckpoint(owner=SA, started_at="t", last_updated="t")
    cp.sessions[plan.corrected_sessions[0].fresh_session_id] = rec_dir.SessionCheckpoint(
        phase="written", old_fact_ids=old[:2], new_fact_ids=new, facts_written=True, crystal_written=crystal,
    )
    with pytest.raises(RuntimeError, match="no replacement"):
        await rec_run(client, plan, cp)
    assert edge.tombstoned == []


@pytest.mark.parametrize("stored", sorted(FORMS))
async def test_recrystallize_resumes_a_checkpoint_in_any_form(edge, client, rec_dir, stored):
    """Interrupted after one tombstone; the file holds ids of either form."""
    make = FORMS[stored]
    old = await seed_vault(client)
    plan = await rec_plan(client)
    real, seen = client.forget, []

    async def crash_on_second(fact_id, **kw):
        if seen:
            raise RuntimeError("interrupted")
        seen.append(fact_id)
        return await real(fact_id, **kw)

    client.forget = crash_on_second
    with pytest.raises(RuntimeError, match="interrupted"):
        await rec_run(client, plan)
    client.forget = real
    path = rec_dir.RecrystallizeCheckpoint.load(client.wallet_address).path()
    data = json.loads(path.read_text())
    for s in data["sessions"].values():
        for key in ("old_fact_ids", "new_fact_ids", "old_fact_ids_tombstoned", "old_crystal_ids_tombstoned"):
            s[key] = [make(i) for i in s[key]]
        s["new_fact_ids_by_old_id"] = {make(k): make(v) for k, v in s["new_fact_ids_by_old_id"].items()}
    path.write_text(json.dumps(data))
    n = len(edge.payload_ids)
    for s in plan.corrected_sessions:
        s.fresh_session_id = "re-minted"  # only the old fact ids can match
        for f in s.facts:
            f.fact_id = make(f.fact_id)
    for f in plan.old_crystals:
        f.fact_id = make(f.fact_id)
    cp = await rec_run(client, plan, rec_dir.RecrystallizeCheckpoint.load(client.wallet_address))
    assert cp.status == "completed"
    assert sorted(edge.tombstoned) == sorted(old), "each old fact is forgotten once, by its payload id"
    assert len(edge.payload_ids) == n + 2, "nothing is written twice"
    for s in cp.sessions.values():
        assert all(UUID.match(i) for i in s.old_fact_ids + s.old_fact_ids_tombstoned + s.new_fact_ids)


@pytest.mark.parametrize("phase", ["written", "tombstoned"])
@pytest.mark.parametrize("write", WORLDS)
async def test_recrystallize_resume_after_the_switch_destroys_nothing(
    tmp_path, monkeypatch, rec_dir, phase, write
):
    edge = FakeDataEdge("v1")
    c = make_client(edge, tmp_path, monkeypatch)
    await seed_vault(c)
    plan = await rec_plan(c)
    real, seen = c.forget, []

    async def crash(fact_id, **kw):
        if phase == "written" or seen:
            raise RuntimeError("interrupted")
        seen.append(fact_id)
        return await real(fact_id, **kw)

    c.forget = crash
    with pytest.raises(RuntimeError, match="interrupted"):
        await rec_run(c, plan)
    c.forget = real
    cp = rec_dir.RecrystallizeCheckpoint.load(c.wallet_address)
    (session,) = cp.sessions.values()
    assert session.phase == phase
    before, n = edge.active_ids("v1"), len(edge.tombstoned)
    switch(edge, write=write)
    with pytest.raises(RuntimeError, match="not indexed"):
        await rec_run(c, plan, cp)
    assert edge.active_ids("v1") == before
    assert len(edge.tombstoned) == n


async def test_recrystallize_plan_holds_payload_ids(edge, client, rec_dir):
    old = await seed_vault(client)
    plan = await rec_plan(client)
    assert sorted(f.fact_id for s in plan.corrected_sessions for f in s.facts) == sorted(old[:2])
    assert [f.fact_id for f in plan.old_crystals] == old[2:]


async def test_recrystallize_resume_of_the_old_crystals(edge, client, rec_dir, form):
    old = await seed_vault(client)
    plan = await rec_plan(client)
    cp = await rec_run(client, plan)
    cp.sessions[rec_dir._OLD_CRYSTALS_KEY] = rec_dir.SessionCheckpoint(
        phase="written", old_fact_ids=[old[2]], old_crystal_ids_tombstoned=[form(old[2])],
    )
    n = len(edge.tombstoned)
    await rec_run(client, plan, cp)
    assert len(edge.tombstoned) == n


async def test_recrystallize_resume_of_a_half_written_session(edge, client, rec_dir, form):
    old = await seed_vault(client)
    plan = await rec_plan(client)
    new = await store(client, "Project Alpha detail 0")
    cp = rec_dir.RecrystallizeCheckpoint(owner=SA, started_at="t", last_updated="t")
    cp.sessions[plan.corrected_sessions[0].fresh_session_id] = rec_dir.SessionCheckpoint(
        old_fact_ids=old[:2], new_fact_ids_by_old_id={form(old[0]): form(new)},
    )
    n = len(edge.payload_ids)
    cp = await rec_run(client, plan, cp)
    assert len(edge.payload_ids) == n + 1 + 1 + 3  # missing fact, Crystal, tombstones
    assert new in cp.sessions[plan.corrected_sessions[0].fresh_session_id].new_fact_ids


async def test_recrystallize_leaves_pinned_facts(edge, client, rec_dir):
    pinned = await store(client, "Lives in Porto", pinned=True)
    await seed_vault(client)
    await rec_run(client, await rec_plan(client))
    assert edge.row(SA, pinned)["isActive"]


# -- old core -------------------------------------------------------------------


@pytest.mark.parametrize("op", sorted(CALLS))
async def test_a_core_without_the_functions_writes_nothing(edge, client, monkeypatch, op):
    fid = await store(client, "Lives in Porto")
    n = len(edge.payload_ids)
    for name in ("lookup_ids", "to_payload_id", "to_subgraph_id", "select_fact_row",
                 "confirm_lookup_query", "confirm_lookup_parse"):
        monkeypatch.delattr(client_mod._fact_ids._core, name)
    with pytest.raises(RuntimeError, match="totalreclaw-core"):
        await CALLS[op](client, fid)
    assert len(edge.payload_ids) == n


def test_the_core_floor_carries_the_functions():
    """2.8.0rc1 lacks the fact-id functions, rc2 the stop-word fix and 2.8.0 the
    sealed local files (#945), 2.9.0rc1-rc3 the ranking fix (#1069), rc4 the
    computed account address, rc5 the strict forget entries, rc6 the forget
    text that asks first, rc7 the prompt rule about memory talk and rc8 the rule
    that a shared name makes no duplicate. 3.0.0 has keyed search tags only, and rc3
    is its first build with no unkeyed function left; it lacks the sign-in to the
    relay, which rc4 has, so rc4 is the floor."""
    from packaging.requirements import Requirement

    text = (Path(__file__).parents[1] / "pyproject.toml").read_text()
    req = Requirement(re.search(r'"(totalreclaw-core[^"]*)"', text).group(1))
    assert not req.specifier.contains("2.8.0rc1", prereleases=True)
    assert not req.specifier.contains("2.8.0rc2", prereleases=True)
    assert not req.specifier.contains("2.8.0")
    assert not req.specifier.contains("2.9.0rc3", prereleases=True)
    assert not req.specifier.contains("2.9.0rc4", prereleases=True)
    assert not req.specifier.contains("2.9.0rc5", prereleases=True)
    assert not req.specifier.contains("2.9.0rc6", prereleases=True)
    assert not req.specifier.contains("2.9.0rc7", prereleases=True)
    assert not req.specifier.contains("2.9.0rc8", prereleases=True)
    assert not req.specifier.contains("2.9.0rc9", prereleases=True)
    assert not req.specifier.contains("2.9.0")
    assert not req.specifier.contains("3.0.0rc1", prereleases=True)
    assert not req.specifier.contains("3.0.0rc2", prereleases=True)
    assert not req.specifier.contains("3.0.0rc3", prereleases=True)
    assert req.specifier.contains("3.0.0rc4", prereleases=True)
    assert req.specifier.contains("3.0.0")


# -- review of #874: polling cost, batch confirm, forget ledger, Crystal ------


class FakeClock:
    def __init__(self, monkeypatch):
        self.t, self.sleeps = 0.0, []
        monkeypatch.setattr(ci, "_now", lambda: self.t)
        monkeypatch.setattr(ci, "_sleep", self.sleep)

    async def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.t += seconds


def counting(client):
    calls = []
    real = client.relay.query_subgraph

    async def query(gql, variables, chain=None):
        calls.append(variables)
        return await real(gql, variables)

    client.relay.query_subgraph = query
    return calls


async def test_confirm_backs_off_within_the_budget(edge, client, monkeypatch):
    fid = await store(client, "Likes tea")
    clock = FakeClock(monkeypatch)
    calls = counting(client)
    assert await ci.confirm_indexed(fid, client.relay, owner=SA, expect="inactive",
                                    poll_interval_ms=1000, timeout_ms=30_000) is False
    assert clock.sleeps == [1, 2, 4, 8, 15]
    assert len(calls) == 6


@pytest.mark.parametrize("expect", ["active", "inactive"])
async def test_confirm_resolves_on_the_poll_that_sees_it(edge, client, monkeypatch, expect):
    fid = await store(client, "Likes tea")
    if expect == "inactive":
        await client.forget(fid)
    clock = FakeClock(monkeypatch)
    assert await ci.confirm_indexed(fid, client.relay, owner=SA, expect=expect) is True
    assert clock.sleeps == []


async def test_forget_of_a_row_that_never_appears_stops_early(edge, client, monkeypatch):
    clock = FakeClock(monkeypatch)
    calls = counting(client)
    assert await ci.confirm_indexed("00000000-0000-4000-8000-000000000000", client.relay, owner=SA,
                                    expect="inactive", poll_interval_ms=1000, timeout_ms=30_000) is False
    assert len(calls) == ci.MISSING_GIVE_UP_POLLS == 3
    assert clock.sleeps == [1, 2]


async def test_a_new_fact_may_take_the_whole_budget_to_appear(edge, client, monkeypatch):
    FakeClock(monkeypatch)
    calls = counting(client)
    assert await ci.confirm_indexed("00000000-0000-4000-8000-000000000000", client.relay, owner=SA,
                                    expect="active", poll_interval_ms=1000, timeout_ms=30_000) is False
    assert len(calls) == 6


async def test_unconfirmed_forget_is_partial_never_deleted(edge, client, monkeypatch):
    FakeClock(monkeypatch)
    monkeypatch.setattr(ci, "_default_timeout_ms", lambda: 30_000)
    monkeypatch.setattr(ci, "_default_poll_ms", lambda: 1000)
    edge.indexing = False  # the tombstone is sent but never shows
    out = json.loads(await tools.forget({"fact_id": "00000000-0000-4000-8000-000000000000"}, hermes_state(client)))
    assert out.get("error")
    result = await client.forget("00000000-0000-4000-8000-000000000000")
    assert result["success"] is True and result["partial"] is True


async def test_confirm_many(edge, client, monkeypatch, form):
    FakeClock(monkeypatch)
    monkeypatch.setattr(ci, "BATCH_SIZE", 2)
    ids = [await store(client, f"Fact {i}") for i in range(5)]
    calls = counting(client)
    assert await ci.confirm_indexed_many([form(i) for i in ids], client.relay, owner=SA) is True
    assert len(calls) == 3  # one poll, three chunks
    assert all(v["owner"] == SA for v in calls)
    del edge.facts[edge.read][ids[3] if edge.read == "v1" else composite_id(SA, ids[3])]
    assert await ci.confirm_indexed_many(ids, client.relay, owner=SA) is False
    await client.forget(ids[0])
    assert await ci.confirm_indexed_many(ids[:3], client.relay, owner=SA) is False
    assert await ci.confirm_indexed_many(ids[:1], client.relay, owner=SA, expect="inactive") is True


async def test_confirm_many_refuses_another_accounts_id(edge, client):
    with pytest.raises(ValueError, match="another account"):
        await ci.confirm_indexed_many(["x", f"{OTHER}:y"], client.relay, owner=SA)


async def test_recrystallize_confirms_in_batches(edge, client, rec_dir, monkeypatch):
    for i in range(4):
        await client.remember(f"Project Alpha detail {i}", embedding=fake_embedding("Project Alpha"),
                              extra_metadata={"session_id": "giant"})
    plan = await rec_plan(client)
    real = edge.query
    by_query = []

    async def query(gql, variables, chain=None):
        if "id_in" in gql and "isActive" in gql and "encryptedBlob" not in gql:
            by_query.append(len(variables["ids"]))
        return await real(gql, variables)

    client.relay.query_subgraph = query
    calls = []
    real_many = ci.confirm_indexed_many

    async def spy(ids, *a, **k):
        calls.append((len(ids), k.get("expect", "active")))
        return await real_many(ids, *a, **k)

    monkeypatch.setattr(ci, "confirm_indexed_many", spy)
    cp = await rec_run(client, plan)
    assert cp.status == "completed"
    assert (5, "active") in calls  # four facts and the Crystal, one call


async def test_forget_of_a_just_written_fact_goes_into_the_forget_ledger(edge, client, form):
    state = hermes_state(client)
    edge.indexing = False
    fid = json.loads(await tools.remember({"text": "User is vegetarian", "force": True}, state))["fact_id"]
    out = json.loads(await tools.forget({"fact_id": form(fid)}, state))
    assert out["deleted"] is True
    (entry,) = client.forget_ledger.entries()
    assert (entry["id"], entry["text"]) == (fid, "User is vegetarian")
    assert entry.get("embedding")


async def test_internal_forget_of_a_just_written_fact_records_nothing(edge, client):
    edge.indexing = False
    fid = await store(client, "User is vegetarian")
    ledger_for(client).record(fid, "User is vegetarian", None)
    await client.forget(fid)
    assert client.forget_ledger.entries() == []


async def test_recrystallize_a_missing_crystal_id_is_retried_on_resume(edge, client, rec_dir):
    old = await seed_vault(client)
    plan = await rec_plan(client)
    real = client.remember

    async def no_id(*a, **k):
        await real(*a, **k)
        return None

    client.remember = no_id
    with pytest.raises(RuntimeError, match="Crystal"):
        await rec_run(client, plan)
    assert edge.tombstoned == []
    cp = rec_dir.RecrystallizeCheckpoint.load(client.wallet_address)
    (session,) = cp.sessions.values()
    assert session.facts_written and not session.crystal_written
    client.remember = real
    assert (await rec_run(client, plan, cp)).status == "completed"
    assert sorted(edge.tombstoned) == sorted(old)
