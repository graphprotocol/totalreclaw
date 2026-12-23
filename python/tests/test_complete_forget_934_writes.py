"""The complete forget: writes under way, quota and certainty, on the real send
code over the simulated bundler (#934)."""
import asyncio
import json
import time
from unittest.mock import patch

import pytest

from totalreclaw import forget_op, userop
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.claims_helper import compute_entity_trapdoors
from totalreclaw.crypto import generate_blind_indices
from totalreclaw.userop import UserOpAmbiguousError
from totalreclaw.write_gate import RecentWriteLedger, ledger_for

from .fakes.fake_dataedge import _decode
from .fakes.fake_erc4337 import HttpFault, VirtualClock, World
from .test_complete_forget_934 import (  # noqa: F401 - fixtures
    BIRDS, PIZZA, PUBLIC_SECONDS, SA, SCUBA, _forget, _refusal, env, fake_embedding,
)


@pytest.fixture(autouse=True)
def _write_state():
    """These tests run the real send code; its per-account state must not reach
    other tests (the same account is used there)."""
    def reset():
        userop._reset_write_state_for_tests()
        userop._reset_sender_locks_for_tests()
        userop._reset_deployed_cache_for_tests()
    reset()
    yield
    reset()


def states(vault, word="scuba"):
    """Active rows (truth, not what the subgraph lists) that state the content."""
    return [i for i, r in vault.rows.items() if r["active"] and word in json.dumps(vault.open(i)).lower()]


class ChainVault:
    """The vault of the tests, with the real userop code over the ERC-4337 simulator."""

    def __init__(self, vault, world):
        self.vault, self.world, self.done = vault, world, 0

    def sync(self):
        for p in self.world.executed_payloads[self.done:]:
            f = _decode(p)
            fid = f[1][0].decode()
            if f[6][0] < 0.3:
                if fid in self.vault.rows:
                    self.vault.rows[fid]["active"] = False
            else:
                self.vault.rows[fid] = {"blob": "0x" + f[4][0].hex(), "emb": f[13][0].decode() if 13 in f else None,
                                        "active": True, "createdAt": PUBLIC_SECONDS + 10}
        self.done = len(self.world.executed_payloads)


@pytest.fixture
def chain(env, monkeypatch):
    # A context of its own: it is undone before ``env`` puts back what it
    # patched, so its fake senders do not stay in place for later tests.
    with monkeypatch.context() as m:
        state, client, vault = env
        w = World()
        VirtualClock(m, w)
        acct = w.acct(SA)
        acct.code_history.append((0, True)); acct.nonce_history.append((0, 5))
        cv = ChainVault(vault, w)
        real_q = vault.query_subgraph

        async def q(*a, **k):
            w.tick(); cv.sync()
            return await real_q(*a, **k)
        client._relay.query_subgraph = q
        m.setattr(forget_op, "build_and_send_userop_batch", userop.build_and_send_userop_batch)
        m.setattr("totalreclaw.operations.build_and_send_userop", userop.build_and_send_userop)
        m.setattr("totalreclaw.operations.build_and_send_userop_batch", userop.build_and_send_userop_batch)
        yield state, client, vault, w, cv


def limit_quota(w, limit):
    real = w._send
    refused = []

    def send(op):
        if w.quota_used + w._n_facts(op) > limit:
            refused.append(w._n_facts(op))
            raise HttpFault(403, json.dumps({"success": False, "error_code": "quota_exceeded",
                                             "error_message": "quota", "current_usage": limit, "limit": limit}))
        return real(op)
    w._send = send
    return refused


def _later(client, seconds=24 * 3600 * 2):
    led = ledger_for(client); led._clock = lambda: time.monotonic() + seconds; led.blobs(); return led


def test_a_single_remember_under_way_is_seen(env):
    state, client, vault = env
    target, got = vault.add(SCUBA), {}

    async def send(**kw):
        assert userop.may_send(kw["fact_ids"])
        got.update(await client.complete_forget(target))
        kw["protobuf_payloads"] = [kw.pop("protobuf_payload")]
        return await vault.send_batch(**kw)
    with patch("totalreclaw.operations.build_and_send_userop", new=send):
        run_sync(client.remember(SCUBA + "!"))
    assert states(vault) and got["complete"] is False and got["reason"] == "write_unknown", got


def test_m55_a_write_that_starts_during_the_batch_makes_the_result_unknown(env):
    state, client, vault = env
    target, led = vault.add(SCUBA), ledger_for(client)

    async def other():
        led.record_blob("new", json.dumps({"id": "new", "text": SCUBA + "!", "type": "claim"}), pending=True)
        assert led.claim_send(["new"])
    vault.before_apply = other
    out = _forget(state, target)
    assert out["reason"] == "write_unknown" and [r["id"] for r in out["remaining"]] == ["new"], out


def test_m34_a_refused_forget_leaves_no_mark_on_the_copies(env):
    state, client, vault = env
    a, copy = vault.add(SCUBA), vault.add(SCUBA + ".")
    vault.send_errors = [_refusal("no"), _refusal("no")]
    assert _forget(state, a)["reason"] == "write_failed"
    assert not ledger_for(client).is_forgetting(copy)
    assert run_sync(client.pin_fact(copy))["success"]


@pytest.mark.parametrize("error", [None, UserOpAmbiguousError("?")])
def test_m58_m59_a_removed_row_is_never_sent_again_however_late(env, error):
    state, client, vault = env
    a = vault.add(SCUBA); vault.send_errors = [error]
    _forget(state, a); _later(client)
    assert not ledger_for(client).claim_send([a])


def test_m19_m20_m21_a_cleaned_summary_can_be_found_again(env):
    state, client, vault = env
    a = vault.add(SCUBA)
    vault.add(f"Egypt trip was planned. {SCUBA}.", kind="summary", metadata={"subtype": "session_crystal"},
              extra={"entities": [{"name": "Egypt", "type": "place"}]})
    _forget(state, a)
    new = next(op for op in vault.sends[0] if not op["tombstone"])
    text = vault.open(new["id"])["text"]
    want = {"word": generate_blind_indices(text), "entity": compute_entity_trapdoors([{"name": "Egypt", "type": "place"}]),
            "lsh": client._get_lsh_hasher().hash(fake_embedding(text))}
    missing = [k for k, tags in want.items() if not tags or not set(tags) <= set(new["tags"])]
    assert missing == []


def test_m70_a_cleaned_summary_of_an_unknown_batch_counts_as_sent(env):
    state, client, vault = env
    a = vault.add(SCUBA); vault.crystal(f"Trip was planned. {SCUBA}.")
    vault.send_errors = [UserOpAmbiguousError("?")]
    _forget(state, a)
    led = ledger_for(client); pending = led.pending_ids()
    assert pending and led.block(pending) == pending


def test_m77_m78_a_lost_write_is_unsent_again():
    led = RecentWriteLedger()
    led.record_blob("x", "{}", pending=True); assert led.claim_send(["x"]); led.record_blob("x", "{}")
    led.lost("x")
    assert led.pending_ids() == {"x"}
    assert led.block(["x"]) == set(), "nothing of it is stored"
    assert not led.claim_send(["x"])


def test_m91_a_lost_write_may_be_sent_again(env):
    state, client, vault = env
    led = ledger_for(client); led.record_blob("x", "{}", pending=True); led.claim_send(["x"])
    client._release_lost_writes(["x"])
    assert led.claim_send(["x"]) and "x" in led.pending_ids()


def test_m82_a_change_is_refused_when_the_forget_list_cannot_be_checked(env):
    state, client, vault = env
    a, b = vault.add(SCUBA), vault.add(PIZZA); _forget(state, a)
    with patch("totalreclaw_core.rows_hits", side_effect=RuntimeError("no")):
        assert run_sync(client.pin_fact(b))["success"] is False


def test_m83_a_refused_change_leaves_nothing_in_the_write_ledger(env):
    state, client, vault = env
    a, kept = vault.add(SCUBA), vault.add(f"{SCUBA} and User plays chess online")
    _forget(state, a); before = {i for i, _, _ in ledger_for(client).blobs()}
    assert run_sync(client.pin_fact(kept))["success"] is False
    assert {i for i, _, _ in ledger_for(client).blobs()} == before


def test_m102_a_sent_write_is_not_named_as_not_stored(env):
    state, client, vault = env
    target, got = vault.add(SCUBA), {}

    async def send(**kw):
        assert userop.may_send(kw["fact_ids"])
        vault.send_errors = [_refusal("no")]
        got.update(await client.complete_forget(target))
        return await vault.send_batch(**kw)
    with patch("totalreclaw.operations.build_and_send_userop_batch", new=send):
        run_sync(client.remember_batch([{"text": SCUBA + "!"}, {"text": PIZZA}]))
    assert "not_stored" not in got and got["remaining_count"] == 1, got


def test_m06_a_refusal_before_any_send_is_a_certain_failure(chain):
    state, client, vault, w, cv = chain
    a = vault.add(SCUBA)

    with patch.object(w, "simulate", side_effect=RuntimeError("AA99 not today")):
        out = _forget(state, a)
    assert out["reason"] == "write_failed" and not w.events, out
    assert client.forget_ledger.entries() == []


def test_m14_rows_removed_a_moment_ago_are_not_removed_twice(env):
    state, client, vault = env
    a, copy, c = vault.add(SCUBA), vault.add(SCUBA + "."), vault.add(SCUBA + "!", pinned=True)
    _forget(state, a)
    vault.rows[a]["active"] = vault.rows[copy]["active"] = True  # the subgraph is behind
    d = vault.add(SCUBA + " ")
    _forget(state, d)
    assert [op["id"] for op in vault.sends[-1]] == [d]


def test_m88_quota_at_a_second_send_is_not_certain(chain):
    """The status says not_found for a live op; the second send is refused because the first used the allowance."""
    state, client, vault, w, cv = chain
    a = vault.add(SCUBA); vault.add(SCUBA + "."); limit_quota(w, 2)
    w.mine_delay = 40; w.status_lies["*"] = 2
    out = _forget(state, a); w.advance(120); cv.sync()
    assert states(vault) == [] and out["reason"] == "write_unknown", out


def test_m89_quota_while_waiting_is_not_certain(chain):
    """The op was accepted; the relay then refuses the status calls for the allowance."""
    state, client, vault, w, cv = chain
    a, real, sent = vault.add(SCUBA), w.relay_rpc, []

    def rpc(method, params):
        if sent and "UserOperation" in method:
            raise HttpFault(403, json.dumps({"success": False, "error_code": "quota_exceeded",
                                             "error_message": "quota", "current_usage": 1, "limit": 1}))
        out = real(method, params)
        if method == "eth_sendUserOperation": sent.append(1)
        return out
    w.relay_rpc = rpc
    out = _forget(state, a); w.advance(120); cv.sync()
    assert sent and states(vault) == [] and out["reason"] == "write_unknown", out


def test_lost_copy_is_not_sent_again_after_the_forget(chain):
    """A second remember of the same content was accepted and then dropped; the forget of the first one runs."""
    state, client, vault, w, cv = chain
    a = vault.add(SCUBA)
    w.drop_next = 1
    run_sync(client.remember(SCUBA + "!"))
    out = _forget(state, a); w.advance(60); cv.sync()
    assert not (out["complete"] and states(vault))


def test_a_cancelled_forget_frees_the_lock_and_leaves_no_mark(env):
    state, client, vault = env
    a, b = vault.add(SCUBA), vault.add(BIRDS)

    async def go():
        async def hang(): await asyncio.sleep(30)
        vault.after_read = hang
        t = asyncio.create_task(client.complete_forget(a)); await asyncio.sleep(.1); t.cancel()
        await asyncio.gather(t, return_exceptions=True)
        return await asyncio.wait_for(client.complete_forget(b), 5)
    out = run_sync(go()); assert out["deleted"]
    assert run_sync(client.pin_fact(a))["success"], "a cancelled forget must leave no mark"


def test_a_single_remember_is_recorded_with_its_reason_and_entities(env):
    """From the start: a forget may run before the full text is recorded."""
    state, client, vault = env
    seen = []

    async def stop(**kw):
        seen.extend(json.loads(b) for _, b, _ in ledger_for(client).blobs())
        return "id"
    with patch("totalreclaw.client.store_fact", new=stop):
        run_sync(client.remember(PIZZA, reasoning=SCUBA, entities=[{"name": "Egypt", "type": "place"}]))
    [blob] = seen
    assert blob["reasoning"] == SCUBA and blob["entities"] == [{"name": "Egypt", "type": "place"}], blob
