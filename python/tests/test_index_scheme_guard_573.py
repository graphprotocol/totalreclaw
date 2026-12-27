"""Pin / unpin / retype / set_scope index-scheme guard (internal#573, spec 4.4/5.3).

The guard reads ``indexScheme`` from the fact lookup of #874 with the field
selected (``FACT_BY_ID_QUERY_WITH_SCHEME``: ``facts(where: { id_in, owner })``,
payload id or V2 subgraph id in, foreign id refused before any read). There is
no second, bare-id guard query. The other by-id readers keep the plain
``FACT_BY_ID_QUERY``, so a subgraph without the field (a rollback) refuses only
the four changes.
"""
from __future__ import annotations

import base64
import inspect
import json
import threading
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw import operations, retype_setscope
from totalreclaw.claims_helper import build_canonical_claim_v1
from totalreclaw.client import TotalReclaw
from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
from totalreclaw.fact_ids import lookup_ids
from totalreclaw.operations import (
    FACT_BY_ID_QUERY,
    FACT_BY_ID_QUERY_WITH_SCHEME,
    INDEX_SCHEME_UNCONFIRMED_CODE,
    INDEX_SCHEME_OLDER_MSG,
    INDEX_SCHEME_UNCONFIRMED_MSG,
    IndexSchemeUnconfirmedError,
    require_keyed_fact,
)
from totalreclaw.relay import RelayClient, RelayReadBlocked, SubgraphQueryError
from totalreclaw.write_gate import KeyedWriteRecord, keyed_writes_for

MN = (
    "abandon abandon abandon abandon abandon abandon abandon abandon "
    "abandon abandon abandon about"
)
SA = "0x2c0cf74b2b76110708ca431796367779e3738250"
OTHER = "0x" + "99" * 20
KEYS = derive_keys_from_mnemonic(MN)
OLD_SUBGRAPH_ERROR = {"errors": [{"message": "Type `Fact` has no field `indexScheme`"}]}

from eth_account import Account as _Account

_Account.enable_unaudited_hdwallet_features()
_EOA = _Account.from_mnemonic(MN, account_path="m/44'/60'/0'/0/0")
EOA_ADDR, EOA_KEY = _EOA.address, bytes(_EOA.key)


def _blob_hex(text="Prefers dark mode", pinned=False) -> str:
    class F:
        pass

    f = F()
    f.text, f.type, f.source, f.scope = text, "preference", "user", "unspecified"
    f.reasoning = f.entities = f.volatility = None
    f.confidence = 0.9
    claim = build_canonical_claim_v1(
        f, importance=7, created_at="2026-11-01T00:00:00.000Z", claim_id="x",
        pin_status="pinned" if pinned else None)
    return "0x" + base64.b64decode(encrypt(claim, KEYS.encryption_key)).hex()


def _row(fid, scheme=1, owner=SA, pinned=False):
    """One subgraph row as ``FACT_BY_ID_QUERY_WITH_SCHEME`` selects it."""
    f = {
        "id": fid, "owner": owner, "encryptedBlob": _blob_hex(pinned=pinned),
        "encryptedEmbedding": None, "decayScore": "1", "timestamp": "1", "createdAt": "1",
        "isActive": True, "contentFp": "c",
    }
    if scheme is not None:
        f["indexScheme"] = scheme
    return f


class FakeRelay:
    """Relay stand-in for #874's fact lookup.

    ``mode`` drives the answer to every ``FACT_BY_ID_QUERY`` (the fetch and
    the guard read the same query): ``ok`` / ``zero`` / ``missing`` return
    the row with that ``indexScheme``; ``old_subgraph`` (GraphQL error body),
    ``malformed``, ``null`` (no row) and ``boom`` fail the lookup itself.
    ``rows`` (keyed by raw subgraph id, the V2 composite id included) is
    consulted first. ``lookups`` records every lookup with its variables.
    """

    def __init__(self, mode="ok", owner=SA):
        self.mode = mode
        self.owner = owner
        self.rows: dict[str, dict] = {}
        self.inactive: set[str] = set()
        self.lookups: list[tuple[str, dict]] = []
        self.other_queries = 0
        self.relay_url = "https://relay.example"
        self._relay_url = self.relay_url
        self.auth_key_hex = "aa"
        self._auth_key_hex = "aa"
        self.client_id = "t"
        self._client_id = "t"
        self.session_id = None
        self._session_id = None

    async def query_subgraph(self, query, variables, chain=None):
        if "ConfirmLookupMany" in query:  # read-after-write poll
            return {"data": {"facts": [
                {"id": i, "owner": self.owner.lower(), "isActive": i not in self.inactive,
                 "blockNumber": "1"} for i in variables["ids"] if ":" not in i]}}
        if "query FactById(" not in query:
            self.other_queries += 1
            assert "indexScheme" not in query and "fact(id" not in query
            return {"data": {"blindIndexes": [], "facts": []}}
        self.lookups.append((query, dict(variables)))
        if self.mode == "blocked":
            raise RelayReadBlocked(MagicMock(status_code=429, headers={}, json=lambda: {}))
        if self.mode == "boom":
            raise RuntimeError("relay down")
        if self.mode == "old_subgraph":
            return OLD_SUBGRAPH_ERROR
        if self.mode == "malformed":
            return {"data": "nope"}
        found = [self.rows[i] for i in variables["ids"] if i in self.rows]
        if not found and self.mode != "null":
            scheme = {"ok": 1, "zero": 0, "missing": None}[self.mode]
            found = [_row(variables["ids"][0], scheme, self.owner)]
        if "indexScheme" not in query:  # the plain lookup selects no scheme
            found = [{k: v for k, v in f.items() if k != "indexScheme"} for f in found]
        return {"data": {"facts": found}}


class OldSubgraphRelay(FakeRelay):
    """A subgraph without ``indexScheme`` (a rollback): a query that selects the
    field is a GraphQL error; every other query answers normally."""

    async def query_subgraph(self, query, variables, chain=None):
        if "indexScheme" in query:
            self.lookups.append((query, dict(variables)))
            return OLD_SUBGRAPH_ERROR
        return await super().query_subgraph(query, variables, chain)


PIN = lambda relay, **kw: operations.pin_fact(  # noqa: E731
    fact_id="f1", keys=KEYS, owner=SA, relay=relay, eoa_private_key=EOA_KEY,
    eoa_address=EOA_ADDR, sender=SA, **kw)


async def _unpin(relay, **kw):
    return await operations.unpin_fact(
        fact_id="f1", keys=KEYS, owner=SA, relay=relay, eoa_private_key=EOA_KEY,
        eoa_address=EOA_ADDR, sender=SA, **kw)


async def _retype(relay, **kw):
    return await retype_setscope.execute_retype(
        fact_id="f1", new_type="claim", keys=KEYS, owner=SA, relay=relay,
        eoa_private_key=EOA_KEY, eoa_address=EOA_ADDR, sender=SA, **kw)


async def _scope(relay, **kw):
    return await retype_setscope.execute_set_scope(
        fact_id="f1", new_scope="health", keys=KEYS, owner=SA, relay=relay,
        eoa_private_key=EOA_KEY, eoa_address=EOA_ADDR, sender=SA, **kw)


async def _pin(relay, **kw):
    return await PIN(relay, **kw)


OPS = {"pin": _pin, "retype": _retype, "set_scope": _scope}
# unpin needs a pinned source fact; covered separately below
NOT_KEYED_MODES = ["zero", "missing"]  # the row is read and is not confirmed keyed
FAILED_LOOKUP_MODES = ["old_subgraph", "null", "malformed", "boom"]  # the lookup itself fails


@pytest.fixture
def sends():
    """Patch every UserOp sender and the feedback writer; record calls."""
    calls = {"userop": [], "feedback": []}

    async def _send(**kw):
        calls["userop"].append(kw)
        return "0xhash"

    with patch.object(operations, "build_and_send_userop_batch", side_effect=_send), \
         patch.object(retype_setscope, "build_and_send_userop_batch", side_effect=_send), \
         patch.object(operations, "maybe_write_feedback_for_pin",
                      side_effect=lambda *a, **k: calls["feedback"].append(1)), \
         patch("totalreclaw.confirm_indexed.confirm_indexed", new=AsyncMock(return_value=True)):
        yield calls


def _refusal(op, result_or_exc):
    """The guard's own refusal: an exception for pin / unpin, a result for the rest."""
    if op in ("pin", "unpin"):
        return isinstance(result_or_exc, IndexSchemeUnconfirmedError)
    return (
        isinstance(result_or_exc, dict)
        and result_or_exc.get("success") is False
        and result_or_exc.get("error_code") == INDEX_SCHEME_UNCONFIRMED_CODE
        and result_or_exc.get("error") == INDEX_SCHEME_OLDER_MSG
        and result_or_exc.get("fact_id") == "f1"
    )


async def _run(op, relay, **kw):
    try:
        return await OPS[op](relay, **kw)
    except IndexSchemeUnconfirmedError as e:
        return e


# --------------------------------------------------------------------------
# pin / retype / set_scope / unpin through the guard
# --------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("op", sorted(OPS))
async def test_keyed_fact_proceeds_on_the_874_lookup_before_userop(op, sends):
    """One fact lookup in total: it fetches the row and carries ``indexScheme``."""
    relay = FakeRelay("ok")
    order = []
    orig = relay.query_subgraph

    async def spy(q, v, chain=None):
        order.append(("lookup", len(sends["userop"])))
        return await orig(q, v, chain)

    relay.query_subgraph = spy
    result = await _run(op, relay)
    assert not isinstance(result, Exception)
    assert result["success"] is True
    assert len(relay.lookups) == 1 and order == [("lookup", 0)]  # before any UserOp
    assert relay.lookups[0][0] == FACT_BY_ID_QUERY_WITH_SCHEME
    assert relay.lookups[0][1] == {"ids": lookup_ids(SA, "f1"), "owner": SA.lower()}
    assert len(sends["userop"]) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("op", sorted(OPS))
@pytest.mark.parametrize("mode", NOT_KEYED_MODES)
async def test_not_keyed_fact_is_refused_and_nothing_is_sent(op, mode, sends):
    relay = FakeRelay(mode)
    result = await _run(op, relay)
    assert _refusal(op, result), mode
    assert len(relay.lookups) == 1  # the row was read once; nothing else was asked
    assert relay.other_queries == 0
    assert sends["userop"] == [] and sends["feedback"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("op", sorted(OPS))
@pytest.mark.parametrize("mode", FAILED_LOOKUP_MODES)
async def test_failed_lookup_changes_nothing(op, mode, sends):
    """A lookup that fails is #874's own failure: it raises, or reports not
    found. The guard never sees a row, so nothing is sent."""
    relay = FakeRelay(mode)
    try:
        result = await OPS[op](relay)
    except (SubgraphQueryError, RuntimeError, ValueError) as e:
        # only a subgraph without the field is the guard's own "not now"
        assert isinstance(e, IndexSchemeUnconfirmedError) is (mode == "old_subgraph")
        result = None
    assert result is None or result.get("success") is not True
    assert sends["userop"] == [] and sends["feedback"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("op", sorted(OPS))
async def test_read_block_propagates(op, sends):
    relay = FakeRelay("blocked")
    with pytest.raises(RelayReadBlocked):
        await OPS[op](relay)
    assert sends["userop"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", NOT_KEYED_MODES)
async def test_unpin_guarded_and_refused_without_feedback(mode, sends):
    """Unpin: same guard. Source fact is pinned so the idempotent no-op does not apply."""
    relay = FakeRelay(mode)
    relay.rows["f1"] = _row("f1", {"zero": 0, "missing": None}[mode], pinned=True)
    with pytest.raises(IndexSchemeUnconfirmedError) as ei:
        await _unpin(relay)
    assert str(ei.value) == INDEX_SCHEME_OLDER_MSG
    assert len(relay.lookups) == 1
    assert sends["userop"] == [] and sends["feedback"] == []

    ok = FakeRelay("ok")
    ok.rows["f1"] = _row("f1", 1, pinned=True)
    res = await _unpin(ok)
    assert res["success"] is True and len(ok.lookups) == 1 and len(sends["userop"]) == 1


@pytest.mark.asyncio
async def test_idempotent_noop_changes_nothing(sends):
    """Pinning an already pinned fact: the one lookup, no guard, no write."""
    relay = FakeRelay("ok")
    relay.rows["f1"] = _row("f1", 1, pinned=True)
    res = await _pin(relay)
    assert res.get("idempotent") is True
    assert len(relay.lookups) == 1 and sends["userop"] == []


def _payload_id(payload: bytes) -> str:
    """Field 1 (the id) of one encoded fact or tombstone payload."""
    assert payload[0] == 0x0A
    n = shift = 0
    i = 1
    while True:
        b = payload[i]
        i += 1
        n |= (b & 0x7F) << shift
        if not b & 0x80:
            break
        shift += 7
    return payload[i:i + n].decode()


@pytest.mark.asyncio
async def test_v2_subgraph_id_is_looked_up_and_the_payload_id_is_written(sends):
    """A V2 id (``<sender>:<payload id>``) is found through the same lookup; the
    tombstone and the result carry the payload id, the raw id stays in the query."""
    relay = FakeRelay("ok")
    v2 = f"{SA.lower()}:f1"
    relay.rows[v2] = _row(v2, 1)
    res = await operations.pin_fact(
        fact_id=v2, keys=KEYS, owner=SA, relay=relay, eoa_private_key=EOA_KEY,
        eoa_address=EOA_ADDR, sender=SA)
    assert res["success"] is True and res["fact_id"] == "f1"
    assert relay.lookups == [
        (FACT_BY_ID_QUERY_WITH_SCHEME, {"ids": lookup_ids(SA, "f1"), "owner": SA.lower()})]
    tombstone, new_fact = sends["userop"][0]["protobuf_payloads"]
    assert _payload_id(tombstone) == "f1" and _payload_id(new_fact) == res["new_fact_id"]
    assert v2 not in json.dumps(res)


@pytest.mark.asyncio
async def test_foreign_id_is_refused_before_any_lookup_or_write(sends):
    relay = FakeRelay("ok")
    with pytest.raises(ValueError) as ei:
        await operations.pin_fact(
            fact_id=f"{OTHER}:f1", keys=KEYS, owner=SA, relay=relay, eoa_private_key=EOA_KEY,
            eoa_address=EOA_ADDR, sender=SA)
    assert not isinstance(ei.value, IndexSchemeUnconfirmedError)
    assert relay.lookups == [] and sends["userop"] == []
    # the guard alone: refused, and it asks the subgraph nothing
    with pytest.raises(IndexSchemeUnconfirmedError):
        await require_keyed_fact(f"{OTHER}:f1", SA, relay)
    assert relay.lookups == [] and relay.other_queries == 0


# --------------------------------------------------------------------------
# the guard function
# --------------------------------------------------------------------------


def _spy(relay):
    """Wrap the relay so the guard's own query (no row given) is recorded."""
    return relay


@pytest.mark.asyncio
async def test_guard_reads_index_scheme_from_the_874_lookup():
    relay = FakeRelay("ok")
    await require_keyed_fact("f1", SA, relay)
    assert relay.lookups == [
        (FACT_BY_ID_QUERY_WITH_SCHEME, {"ids": lookup_ids(SA, "f1"), "owner": SA.lower()})]
    # no bare-id query anywhere: ``fact(id: ...)`` cannot find a V2 row
    assert all("fact(id" not in q for q, _ in relay.lookups)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", NOT_KEYED_MODES + FAILED_LOOKUP_MODES)
async def test_guard_fails_closed(mode):
    relay = FakeRelay(mode)
    with pytest.raises(IndexSchemeUnconfirmedError) as ei:
        await require_keyed_fact("f1", SA, relay)
    older = mode in NOT_KEYED_MODES
    assert str(ei.value) == (INDEX_SCHEME_OLDER_MSG if older else INDEX_SCHEME_UNCONFIRMED_MSG)
    assert len(relay.lookups) == 1 and relay.other_queries == 0


@pytest.mark.asyncio
async def test_guard_read_block_propagates():
    relay = FakeRelay("blocked")
    with pytest.raises(RelayReadBlocked):
        await require_keyed_fact("f1", SA, relay)


@pytest.mark.asyncio
async def test_guard_skips_the_lookup_for_a_fact_written_here():
    relay = FakeRelay("missing")
    await require_keyed_fact("f1", SA, relay, wrote_here=lambda f: f == "f1")
    assert relay.lookups == []
    with pytest.raises(IndexSchemeUnconfirmedError):
        await require_keyed_fact("f1", SA, relay, wrote_here=lambda f: f != "f1")
    assert len(relay.lookups) == 1


@pytest.mark.asyncio
async def test_guard_trusts_the_row_the_caller_already_fetched():
    """The fetch and the guard share one lookup: a row the caller hands in is
    used as it is, with no second query."""
    relay = FakeRelay("ok")
    await require_keyed_fact("f1", SA, relay, fact=_row("f1", 1))
    assert relay.lookups == []
    for scheme in (0, None):
        with pytest.raises(IndexSchemeUnconfirmedError):
            await require_keyed_fact("f1", SA, relay, fact=_row("f1", scheme))
    assert relay.lookups == []


def test_index_scheme_is_selected_by_the_curation_lookup_only():
    """``indexScheme`` is in #874's fact lookup as the four changes use it, and
    in no other query string: the plain lookup keeps the other by-id reads
    working on a subgraph without the field."""
    hits = {
        n for n, v in vars(operations).items() if isinstance(v, str) and "indexScheme" in v
    }
    assert hits == {"FACT_BY_ID_QUERY_WITH_SCHEME"}
    assert "indexScheme" not in FACT_BY_ID_QUERY
    assert FACT_BY_ID_QUERY_WITH_SCHEME == FACT_BY_ID_QUERY.replace(
        "      owner\n", "      owner\n      indexScheme\n"
    )
    assert "id_in: $ids" in FACT_BY_ID_QUERY_WITH_SCHEME
    assert "owner: $owner" in FACT_BY_ID_QUERY_WITH_SCHEME
    assert "fact(id" not in FACT_BY_ID_QUERY_WITH_SCHEME
    # and nowhere else in the package
    import importlib
    import pkgutil

    import totalreclaw

    for info in pkgutil.walk_packages(totalreclaw.__path__, "totalreclaw."):
        try:
            m = importlib.import_module(info.name)
        except Exception:
            continue
        for n, v in vars(m).items():
            if isinstance(v, str) and "indexScheme" in v:
                assert (m.__name__, n) == ("totalreclaw.operations", "FACT_BY_ID_QUERY_WITH_SCHEME")
    assert "indexScheme" not in inspect.getsource(retype_setscope)


# --------------------------------------------------------------------------
# KeyedWriteRecord
# --------------------------------------------------------------------------


def test_record_ttl_cap_discard_and_ids_only():
    t = [0.0]
    rec = KeyedWriteRecord(ttl_seconds=10, max_entries=3, clock=lambda: t[0])
    rec.add("a")
    assert rec.contains("a") and not rec.contains("b")
    t[0] = 9.9
    assert rec.contains("a")
    t[0] = 10.1
    assert not rec.contains("a")
    for i in "wxyz":
        rec.add(i)
    assert not rec.contains("w") and rec.contains("x") and rec.contains("z")  # cap 3
    rec.discard("z")
    assert not rec.contains("z")
    rec.add(None)
    rec.add("")
    assert not rec.contains(None)


def test_record_default_ttl_and_cap_match_ledger():
    from totalreclaw import write_gate

    rec = KeyedWriteRecord()
    assert rec._ttl == write_gate.LEDGER_TTL_SECONDS == 15 * 60
    assert rec._max == write_gate.LEDGER_MAX_ENTRIES == 256


def test_record_thread_safe():
    rec = KeyedWriteRecord(max_entries=256)

    def work(k):
        for i in range(500):
            rec.add(f"{k}-{i}")
            rec.contains(f"{k}-{i}")
            if i % 7 == 0:
                rec.discard(f"{k}-{i}")

    ts = [threading.Thread(target=work, args=(k,)) for k in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len(rec._ids) <= 256


def test_one_record_per_client_object():
    class C:
        pass

    a, b = C(), C()
    assert keyed_writes_for(a) is keyed_writes_for(a)
    assert keyed_writes_for(a) is not keyed_writes_for(b)


# --------------------------------------------------------------------------
# Pin right after remember (client level)
# --------------------------------------------------------------------------


def _client(relay):
    c = TotalReclaw(mnemonic=MN, relay_url="https://relay.example", wallet_address=SA)
    c._relay = relay
    c._ensure_registered = AsyncMock()
    c._ensure_chain_id = AsyncMock(return_value=100)
    return c


@pytest.fixture
def client_env(sends):
    with patch.object(operations, "build_and_send_userop", new=AsyncMock(return_value="0xh")):
        yield sends


@pytest.mark.asyncio
async def test_pin_right_after_remember(client_env):
    sends = client_env
    relay = FakeRelay("missing")  # the subgraph row does not say index scheme 1
    c = _client(relay)
    fid = await c.remember("Prefers dark mode", importance=7)
    # (a) same client: the guard is skipped, so one lookup (the fetch), one UserOp
    res = await c.pin_fact(fid)
    assert res["success"] is True
    assert len(relay.lookups) == 1
    assert len(sends["userop"]) == 1
    new_id = res["new_fact_id"]
    # (e) retype right after pin skips the guard for the new id
    res2 = await c.retype(new_id, "claim")
    assert res2["success"] is True and len(relay.lookups) == 2

    # (b) fresh client object, same keys: refused, no UserOp
    sends["userop"].clear()
    c2 = _client(FakeRelay("missing"))
    with pytest.raises(IndexSchemeUnconfirmedError) as ei:
        await c2.pin_fact(fid)
    assert str(ei.value) == INDEX_SCHEME_OLDER_MSG
    assert len(c2._relay.lookups) == 1 and c2._relay.other_queries == 0
    assert sends["userop"] == []

    # (c) same client, clock past 15 min: the guard runs and refuses
    rec = keyed_writes_for(c)
    now = [1000.0]
    rec._ids.clear()  # entries from the real clock would break the prune order
    rec._clock = lambda: now[0]
    fid2 = await c.remember("Likes green tea", importance=6)
    now[0] += 15 * 60 + 1
    with pytest.raises(IndexSchemeUnconfirmedError):
        await c.pin_fact(fid2)
    assert len(relay.lookups) == 3 and relay.other_queries == 0


@pytest.mark.asyncio
async def test_forget_and_lost_write_drop_the_record(client_env):
    relay = FakeRelay("missing")
    c = _client(relay)
    fid = await c.remember("Prefers dark mode", importance=7)
    assert keyed_writes_for(c).contains(fid)
    c._release_lost_writes([fid])
    assert not keyed_writes_for(c).contains(fid)
    with pytest.raises(IndexSchemeUnconfirmedError):
        await c.pin_fact(fid)
    assert len(relay.lookups) == 1 and relay.other_queries == 0

    fid2 = await c.remember("Likes green tea", importance=6)
    assert keyed_writes_for(c).contains(fid2)
    with patch("totalreclaw.client.forget_fact", new=AsyncMock(return_value=True)):
        await c.forget(fid2)
    assert not keyed_writes_for(c).contains(fid2)


@pytest.mark.asyncio
async def test_remember_batch_records_ids(client_env):
    relay = FakeRelay("missing")
    c = _client(relay)
    with patch("totalreclaw.client.store_fact_batch", new=AsyncMock(return_value=["b1", "b2"])):
        ids = await c.remember_batch([{"text": "one fact"}, {"text": "two fact"}])
    assert list(ids) == ["b1", "b2"]
    assert keyed_writes_for(c).contains("b1") and keyed_writes_for(c).contains("b2")


# --------------------------------------------------------------------------
# Hermes tools: refusal text, and no confirmation asked before the guard
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_hermes_pin_and_retype_return_error_msg(client_env):
    from totalreclaw.hermes import tools

    c = _client(FakeRelay("zero"))
    state = MagicMock()
    state.get_client.return_value = c
    out = json.loads(await tools.pin({"fact_id": "f1"}, state))
    assert out == {"error": INDEX_SCHEME_OLDER_MSG}
    out = json.loads(await tools.retype({"fact_id": "f1", "new_type": "claim"}, state))
    assert out == {"error": INDEX_SCHEME_OLDER_MSG}
    out = json.loads(await tools.set_scope({"fact_id": "f1", "new_scope": "health"}, state))
    assert out == {"error": INDEX_SCHEME_OLDER_MSG}
    assert client_env["userop"] == [] and c._relay.other_queries == 0


@pytest.mark.asyncio
async def test_hermes_unpin_of_pinned_fact_refuses_before_confirmation(client_env):
    """On a pinned fact that is not confirmed keyed the user is not asked anything."""
    from totalreclaw.hermes import tools

    c = _client(FakeRelay("zero"))
    c.get_fact_pin_status = AsyncMock(return_value=True)
    state = MagicMock()
    state.get_client.return_value = c
    out = json.loads(await tools.unpin({"fact_id": "f1"}, state))
    assert out == {"error": INDEX_SCHEME_OLDER_MSG}
    assert "confirm_token" not in out and client_env["userop"] == []
    assert len(c._relay.lookups) == 1  # the guard's lookup; no fetch, no write
    assert c._relay.other_queries == 0


# --------------------------------------------------------------------------
# A subgraph without indexScheme (a rollback)
# --------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_subgraph_without_index_scheme_refuses_only_the_four_changes(client_env):
    """Pin state, the state read and forget keep working when the subgraph has
    no ``indexScheme`` field; only pin / unpin / retype / set_scope fail, with
    the lookup's own (categorical) error, and they send nothing."""
    from totalreclaw.hermes import tools

    relay = OldSubgraphRelay("ok")
    relay.inactive.add("f1")  # the tombstone below is indexed at once
    c = _client(relay)
    state = MagicMock()
    state.get_client.return_value = c
    assert await c.get_fact_pin_status("f1") is False
    assert await c.get_fact_state("f1") == {"active": True, "pinned": False}
    single = AsyncMock(return_value="0xh")  # every single-payload UserOp
    with patch.object(operations, "build_and_send_userop", new=single):
        assert await c.forget("f1")
        assert single.await_count == 1
        for name, args in (
            ("pin", {"fact_id": "f1"}),
            ("retype", {"fact_id": "f1", "new_type": "claim"}),
            ("set_scope", {"fact_id": "f1", "new_scope": "health"}),
            ("unpin", {"fact_id": "f1"}),
        ):
            out = json.loads(await getattr(tools, name)(args, state))
            # the lookup that carries the field fails; its body is not echoed
            assert "error" in out and "indexScheme" not in json.dumps(out), (name, out)
    assert single.await_count == 1 and client_env["userop"] == []


@pytest.mark.asyncio
async def test_pinned_change_on_old_subgraph_asks_nothing(client_env):
    """A pinned fact on a subgraph without the field: the guard's own lookup
    fails, so the change is refused with the guard's message and the user is
    asked nothing."""
    from totalreclaw.hermes import tools

    relay = OldSubgraphRelay("ok")
    relay.rows["f1"] = _row("f1", pinned=True)
    c = _client(relay)
    state = MagicMock()
    state.get_client.return_value = c
    for name, args in (
        ("unpin", {"fact_id": "f1"}),
        ("retype", {"fact_id": "f1", "new_type": "claim"}),
        ("set_scope", {"fact_id": "f1", "new_scope": "health"}),
    ):
        out = json.loads(await getattr(tools, name)(args, state))
        assert out == {"error": INDEX_SCHEME_UNCONFIRMED_MSG}, name
    assert client_env["userop"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("op", ["pin", "pin_pinned", "unpin", "retype", "set_scope"])
async def test_a_removed_memory_is_not_changed(op, sends):
    """The row is still there and no longer active: nothing is sent."""
    relay = FakeRelay("ok")
    relay.rows["f1"] = {**_row("f1", 1, pinned=op in ("pin_pinned", "unpin")), "isActive": False}
    run = {**OPS, "pin_pinned": _pin, "unpin": _unpin}[op]
    try:
        result = await run(relay)
    except operations.FactRemovedError as e:
        assert str(e) == operations.FACT_REMOVED_MSG
    else:
        assert result == {"success": False, "fact_id": "f1", "error": operations.FACT_REMOVED_MSG}
    assert sends["userop"] == [] and sends["feedback"] == []


@pytest.mark.asyncio
async def test_guard_refuses_a_removed_row_also_when_written_here():
    relay = FakeRelay("ok")
    for wrote in (lambda _: True, None):
        with pytest.raises(operations.FactRemovedError):
            await operations.require_keyed_fact(
                "f1", SA, relay, wrote_here=wrote, fact={**_row("f1"), "isActive": False})
