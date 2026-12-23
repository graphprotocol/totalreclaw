"""A vector with a number that is not finite must not fail a core call.

``json.dumps`` writes it as ``NaN``, which is not JSON, so core refused the
whole list. One test for each caller. The ranking: ``test_reranker.py``.
"""
from __future__ import annotations

import logging
import time
from unittest.mock import AsyncMock, patch

from totalreclaw import same_fact_judge, write_gate
from totalreclaw.agent import lifecycle
from totalreclaw.agent.contradiction import detect_and_resolve_contradictions
from totalreclaw.agent.extraction import ExtractedEntity, ExtractedFact
from totalreclaw.reranker import RerankerResult
from totalreclaw.vectors import finite_vector

NAN = float("nan")
GOOD = [1.0, 0.0]
BROKEN = [NAN, 1.0]


def test_finite_vector() -> None:
    assert finite_vector((1, 0.5)) == [1.0, 0.5]
    for bad in (None, [], BROKEN, [float("inf")], [float("-inf")]):
        assert finite_vector(bad) == []


def test_write_gate() -> None:
    rows = [
        {"id": "b", "text": "tea pot", "embedding": BROKEN},
        {"id": "a", "text": "tea time", "embedding": GOOD},
    ]
    decision = write_gate.decide_write("green tea", GOOD, rows)
    assert decision.action == "skip"
    assert write_gate.decide_write("green tea", BROKEN, rows).action == "store"


def test_same_fact_judge_plan() -> None:
    rows = [{"id": "b", "text": "tea pot", "embedding": BROKEN}]
    for new in (GOOD, BROKEN):
        plan = same_fact_judge.plan_judged_write("green tea", new, rows)
        assert plan["decision"]["action"] == "store"


def test_near_duplicate_check_stays_on_core(caplog) -> None:
    rows = [{"id": "b", "embedding": BROKEN}, {"id": "a", "embedding": GOOD}]
    with caplog.at_level(logging.DEBUG, logger=lifecycle.logger.name):
        assert lifecycle._is_near_duplicate(GOOD, rows) is True
        assert lifecycle._is_near_duplicate(BROKEN, rows) is False
    assert "find_best_near_duplicate failed" not in caplog.text


async def test_a_broken_candidate_does_not_disarm_a_pinned_fact() -> None:
    def existing(fact_id: str, embedding: list, pinned: bool) -> RerankerResult:
        return RerankerResult(
            id=fact_id, text="Pedro's home city is Lisbon", embedding=embedding,
            importance=8, created_at=time.time() - 86400, category="claim",
            pinned=pinned, entities=[{"n": "Pedro", "tp": "person"}],
        )

    fact = ExtractedFact(
        text="Pedro's home city is Porto", type="claim", importance=8, action="ADD",
        source="user", confidence=0.9,
        entities=[ExtractedEntity(name="Pedro", type="person")],
    )
    client = AsyncMock()
    client.recall = AsyncMock(return_value=[
        existing("pin", [1.0, 0.0, 0.0, 0.0], True),
        existing("broken", [NAN, 1.0, 0.0, 0.0], False),
    ])
    with patch("totalreclaw.embedding.get_embedding", return_value=[0.6, 0.8, 0.0, 0.0]):
        assert await detect_and_resolve_contradictions([fact], client) == []
