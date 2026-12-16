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

from tests.test_auto_supersede_guards_rc3 import (
    CFG, FLIGHT, MOVED, PLAIN, _forced_supersede, _fact, fake_embedding,
)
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


def _judged(target_text, new_text, relation, source):
    fact = _fact(new_text, source=source)
    cands = [{"id": "t1", "text": target_text, "embedding": fake_embedding(new_text), "pinned": False}]
    budget = runner.JudgeBudget()

    class Vault:
        async def get_fact_pin_status(self, fid):
            return False

    with _forced_supersede("t1", relation):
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
