"""Auto-extraction duplicate guards: the 6 h vault view feeds the auto path,
recalled facts feed the view, and an assistant-sourced SUPERSET is skipped."""
from __future__ import annotations

import logging
from unittest.mock import patch

import pytest

from totalreclaw import write_gate
from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.client import TotalReclaw
from totalreclaw.reranker import RerankerResult
from totalreclaw.write_gate import decide_write, ledger_for, view_cache_for

from tests.test_auto_supersede_guards_rc3 import (  # noqa: F401  (_env / judge are fixtures)
    CFG, FLIGHT, MOVED, NEAR_COPY, PLAIN, PinClient, _env, _extract, _fact, _forced_supersede,
    _plugin_state, fake_embedding, judge,
)
from totalreclaw import curated_ledger
from totalreclaw.agent.extraction import ExtractedFact
from tests.test_same_fact_judge_p1 import _v
from tests.test_dedup_context_fetch import _Client, _State, _msgs  # noqa: F401

CAT = "User has a cat."
CAT_EMB = [1.0, 0.0, 0.0, 0.0]


@pytest.fixture(autouse=True)
def _no_model():
    with patch("totalreclaw.embedding.is_model_available_locally", return_value=False):
        yield


def _fetch(client):
    return lifecycle._fetch_recent_memories(_State(client), _msgs("hello there"), "turn")


def test_view_cache_original_makes_auto_path_skip_exact_duplicate():
    client = _Client()  # topical / recent are empty; the ledger is empty
    view_cache_for(client).update([{"id": "orig", "text": CAT, "embedding": CAT_EMB}])
    mems = _fetch(client)
    assert [(m["id"], m["section"]) for m in mems] == [("orig", "cached")]
    decision = decide_write(CAT, CAT_EMB, mems, mode="auto")
    assert not decision.store and decision.match.fact_id == "orig"


def test_recalled_fact_is_not_stored_again_by_auto_extraction():
    client = _Client()
    TotalReclaw._remember_recalled(client, [
        RerankerResult(id="laptop1", text="User owns a ThinkPad laptop", embedding=CAT_EMB),
    ])
    mems = _fetch(client)
    assert not decide_write("User owns a ThinkPad laptop", CAT_EMB, mems, mode="auto").store


def test_recall_skips_forgotten_and_embeddingless_results():
    client = _Client()
    ledger_for(client).forget("gone")
    TotalReclaw._remember_recalled(client, [
        RerankerResult(id="gone", text="old", embedding=CAT_EMB),
        RerankerResult(id="noemb", text="no embedding"),
    ])
    assert view_cache_for(client).candidates() == []


def test_forgotten_cached_fact_does_not_block_a_later_store():
    client = _Client()
    view_cache_for(client).update([{"id": "orig", "text": CAT, "embedding": CAT_EMB}])
    assert not decide_write(CAT, CAT_EMB, _fetch(client), mode="auto").store
    view_cache_for(client).forget("orig")  # what client.forget does
    ledger_for(client).forget("orig")
    mems = _fetch(client)
    assert mems == []
    assert decide_write(CAT, CAT_EMB, mems, mode="auto").store
    # ledger alone also drops it if the cache still held the entry
    view_cache_for(client).update([{"id": "orig", "text": CAT, "embedding": CAT_EMB}])
    assert _fetch(client) == []


def test_prompt_block_is_unchanged_by_the_view_cache():
    def build(with_cache):
        client = _Client(
            topical=[RerankerResult(id="t1", text="User lives in Lisbon", embedding=[0.0, 1.0, 0.0, 0.0])],
            recent=[{"id": "r1", "text": "User booked a flight", "embedding": None, "pinned": False}],
        )
        if with_cache:
            cache = view_cache_for(client)
            cache.update([
                {"id": "c1", "text": CAT, "embedding": CAT_EMB},
                {"id": "c2", "text": "User plays cello", "embedding": [0.0, 0.0, 1.0, 0.0], "pinned": True},
            ])
        mems = _fetch(client)
        return mems, lifecycle._dedup_context_block(mems)

    base_mems, base_block = build(False)
    cached_mems, cached_block = build(True)
    assert cached_block == base_block
    assert {"c1", "c2"} <= {m["id"] for m in cached_mems} - {m["id"] for m in base_mems}


# ------------------------------------------- assistant-sourced SUPERSET


def _judged(target_text, new_text, relation, source, cosine=0.99):
    fact = _fact(new_text, source=source)
    cands = [{"id": "t1", "text": target_text, "embedding": fake_embedding(new_text), "pinned": False}]
    budget = runner.JudgeBudget()

    class Vault:
        async def get_fact_pin_status(self, fid):
            return False

    with _forced_supersede("t1", relation, cosine):
        action = lifecycle._apply_judged_write(
            Vault(), fact, fake_embedding(new_text), cands, [], [], set(), CFG, budget, source_at="",
        )
    return action, budget


def test_assistant_superset_is_skipped_and_logged_without_text(caplog):
    with caplog.at_level(logging.INFO):
        action, budget = _judged(PLAIN, MOVED, "SUPERSET", "assistant")
    assert action == "skip" and budget.protected_skipped == 1
    line = [r.getMessage() for r in caplog.records if "echo" in r.getMessage()]
    assert len(line) == 1 and "t1" in line[0] and PLAIN not in line[0] and MOVED not in line[0]


@pytest.mark.parametrize("relation", ["UPDATE", "NEGATION"])
def test_assistant_update_and_negation_still_store(relation):
    action, _ = _judged(PLAIN, MOVED, relation, "assistant")
    assert action == "store"


def test_user_superset_unchanged():
    # a user-source SUPERSET that drops digit runs is still stored as new
    action, _ = _judged(FLIGHT, "User travels often by plane", "SUPERSET", "user")
    assert action == "store"


def test_assistant_superset_below_the_near_copy_threshold_still_stores():
    # real new detail (cosine 0.90) is stored as before; 0.99 is an echo
    assert _judged(PLAIN, MOVED, "SUPERSET", "assistant", cosine=0.90)[0] == "store"
    assert _judged(PLAIN, MOVED, "SUPERSET", "assistant", cosine=0.99)[0] == "skip"
    assert _judged(PLAIN, MOVED, "SUPERSET", "assistant", cosine=lifecycle.ASSISTANT_ECHO_COSINE)[0] == "skip"


def test_user_curated_target_echo_is_skipped_and_original_intact(judge):
    client = PinClient()
    old = client.seed(PLAIN, pinned=False)
    curated_ledger.record(old, "pin")
    state = _plugin_state(client)
    judge.script = {(PLAIN, NEAR_COPY): "SUPERSET"}
    assert _extract(state, [_fact(NEAR_COPY, source="assistant")]) == []
    assert client.forgotten == [] and client.writes == [] and old in client.facts


def test_curated_target_update_and_negation_still_store(judge):
    for relation in ("UPDATE", "NEGATION"):
        client = PinClient()
        old = client.seed(PLAIN)
        curated_ledger.record(old, "pin")
        state = _plugin_state(client)
        judge.script = {(PLAIN, NEAR_COPY): relation}
        assert _extract(state, [_fact(NEAR_COPY, source="assistant")]) == [NEAR_COPY]
        assert client.forgotten == [] and old in client.facts


def _replace_pending(fact_vec, *, stored_vec, pending_vec, curated=False, source="assistant", relation="SUPERSET",
                     pending_source="user"):
    pending_fact = _fact("User moved to Porto and works at Revolut", "UPDATE", "old1")
    # Only a fact the user said keeps another source from taking its place
    # (internal#928); the tests about echoes use an inferred one to replace.
    pending_fact.source = pending_source
    pending = [(pending_fact, list(pending_vec), {})]
    in_batch = [{"id": "pending-0", "text": pending_fact.text, "embedding": list(pending_vec), "pending": True}]
    mem = [{"id": "old1", "text": PLAIN, "embedding": list(stored_vec), "pinned": False}]
    fact = _fact(NEAR_COPY, source=source)
    budget = runner.JudgeBudget()
    if curated:
        curated_ledger.record("old1", "retype")

    async def decide(llm_config, text, embedding, candidates, budget, **_):
        return {
            "action": "replace_pending",
            "match": {"fact_id": "pending-0", "text": pending_fact.text, "kind": "judged",
                      "similarity": 0.8, "pinned": False},
            "relation": relation, "judged": True, "pairs": [],
        }

    class Vault:
        async def get_fact_pin_status(self, fid):
            return False

    with patch.object(lifecycle, "judge_write_decision", new=decide):
        action = lifecycle._apply_judged_write(
            Vault(), fact, None if fact_vec is None else list(fact_vec), mem, in_batch, pending, set(), CFG,
            budget, source_at="",
        )
    return action, pending, pending_fact, fact


STORED_V = _v(1)
PENDING_V = _v(2)
NEAR_STORED = _v(1, 3, 0.99, 0.141)   # cosine 0.99 with the stored fact, 0 with the pending one
NEAR_PENDING = _v(2, 3, 0.99, 0.141)  # cosine 0.99 with the pending fact, 0 with the stored one
FAR = _v(4)


@pytest.mark.parametrize("vec", [NEAR_STORED, NEAR_PENDING], ids=["near-stored-target", "near-pending-user-fact"])
def test_replace_pending_assistant_near_copy_keeps_the_earlier_batch_fact(vec):
    action, pending, pending_fact, fact = _replace_pending(vec, stored_vec=STORED_V, pending_vec=PENDING_V)
    assert action == "skip"
    assert len(pending) == 1 and pending[0][0] is pending_fact
    assert fact.action == "ADD" and fact.existing_fact_id is None


@pytest.mark.parametrize("relation", ["UPDATE", "NEGATION"])
def test_replace_pending_update_and_negation_are_not_echoes(relation):
    action, pending, _, _ = _replace_pending(
        NEAR_PENDING, stored_vec=STORED_V, pending_vec=PENDING_V, pending_source="user-inferred", relation=relation,
    )
    assert action == "replace_pending" and pending == []


def test_replace_pending_far_assistant_fact_still_replaces():
    action, pending, _, _ = _replace_pending(FAR, stored_vec=STORED_V, pending_vec=PENDING_V, pending_source="user-inferred")
    assert action == "replace_pending" and pending == []


def test_replace_pending_without_an_embedding_is_not_an_echo():
    action, pending, _, _ = _replace_pending(None, stored_vec=STORED_V, pending_vec=PENDING_V, pending_source="user-inferred")
    assert action == "replace_pending" and pending == []


def test_replace_pending_mismatched_embedding_lengths_are_not_an_echo():
    action, _, _, _ = _replace_pending(NEAR_STORED, stored_vec=STORED_V[:4], pending_vec=PENDING_V[:4], pending_source="user-inferred")
    assert action == "replace_pending"


def test_replace_pending_user_near_copy_is_not_an_echo():
    action, _, _, _ = _replace_pending(NEAR_STORED, stored_vec=STORED_V, pending_vec=PENDING_V, source="user")
    assert action == "replace_pending"


def test_replace_pending_curated_target_echo_is_skipped_before_protection(caplog):
    with caplog.at_level(logging.INFO):
        action, pending, pending_fact, _ = _replace_pending(
            NEAR_STORED, stored_vec=STORED_V, pending_vec=PENDING_V, curated=True,
        )
    assert action == "skip" and pending[0][0] is pending_fact
    assert "user_curated" not in caplog.text and "skipped as an echo" in caplog.text


def test_echo_check_rejects_bool_and_missing_cosine():
    fact = _fact(NEAR_COPY, source="assistant")
    assert lifecycle._is_assistant_echo(fact, "SUPERSET", 0.99)
    assert not lifecycle._is_assistant_echo(fact, "SUPERSET", True)
    assert not lifecycle._is_assistant_echo(fact, "SUPERSET", None)


# ------------------------------------------------ recall feeds the view


def test_client_recall_feeds_the_view_cache():
    """Goes through the real ``TotalReclaw.recall`` (search_facts stubbed)."""
    client = TotalReclaw.__new__(TotalReclaw)

    async def noop():
        return None

    client._ensure_address = noop
    client._ensure_registered = noop
    client._get_lsh_hasher = lambda: None
    client._keys = None
    client._wallet_address = "0xabc"
    client._relay = None
    hit = RerankerResult(id="r1", text="User plays the cello", embedding=CAT_EMB)

    async def fake_search(**kw):
        return [hit]

    import asyncio
    with patch("totalreclaw.client.search_facts", new=fake_search):
        out = asyncio.run(client.recall("cello", query_embedding=CAT_EMB))
    assert out == [hit]
    assert [c["id"] for c in view_cache_for(client).candidates()] == ["r1"]
    assert not decide_write("User plays the cello", CAT_EMB, view_cache_for(client).candidates(), mode="auto").store


# --------------------------------------------- stale relist after forget


def test_relisted_forgotten_fact_does_not_block_a_restatement_after_the_ledger_ttl():
    from totalreclaw.write_gate import update_view

    client = _Client()
    now = [0.0]
    ledger_for(client)._clock = lambda: now[0]
    ledger_for(client).forget("old1")  # an UPDATE tombstoned it here
    # the subgraph relists it inside the indexing lag; both gate insert sites use update_view
    update_view(client, [{"id": "old1", "text": "User lives in Lisbon", "embedding": CAT_EMB}])
    now[0] = write_gate.LEDGER_TTL_SECONDS + 60  # the ledger forgets that it forgot
    assert view_cache_for(client).candidates() == []
    mems = _fetch(client)
    assert decide_write("User lives in Lisbon", CAT_EMB, mems, mode="auto").store


# ------------------------------------------------------- end to end


def test_auto_extract_skips_a_duplicate_whose_original_is_only_in_the_view(judge):
    client = PinClient()
    old = client.seed(PLAIN, indexed=False)  # the subgraph does not return it
    facts = client.facts[old]
    view_cache_for(client).update([{"id": old, "text": PLAIN, "embedding": facts["embedding"]}])
    state = _plugin_state(client)
    assert _extract(state, [_fact(PLAIN)]) == []
    assert client.writes == []


def _forgotten_then_relisted(client):
    now = [0.0]
    ledger_for(client)._clock = lambda: now[0]
    ledger_for(client).forget("old1")
    return now


def test_auto_fetch_does_not_cache_a_relisted_forgotten_fact():
    client = _Client(topical=[RerankerResult(id="old1", text="User lives in Lisbon", embedding=CAT_EMB)])
    now = _forgotten_then_relisted(client)
    _fetch(client)
    now[0] = write_gate.LEDGER_TTL_SECONDS + 60
    assert view_cache_for(client).candidates() == []


def test_check_store_does_not_cache_a_relisted_forgotten_fact():
    import asyncio

    client = _Client(topical=[RerankerResult(id="old1", text="User lives in Lisbon", embedding=CAT_EMB)])
    now = _forgotten_then_relisted(client)
    asyncio.run(write_gate.check_store(client, "User lives in Porto", [0.0, 1.0, 0.0, 0.0], mode="auto"))
    now[0] = write_gate.LEDGER_TTL_SECONDS + 60
    assert view_cache_for(client).candidates() == []
