"""A forgotten fact restated in one part of a longer sentence is not stored again.

One sentence, two subjects: the part about something else lowers the cosine of
the whole text below the judge's floor, so the judge was never asked.
"""
from __future__ import annotations

import math

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.same_fact_judge_runner import JudgeBudget
from totalreclaw.forget_guard import MAX_CHECK_PARTS, check_parts

FORGOTTEN = "User always has a flat white in the morning, before work."
RESTATED = "User starts their workday with a flat white at a café and was comparing the cost of filter coffee versus pods."
PART = "User starts their workday with a flat white at a café"


def _at(cos: float) -> list[float]:
    return [cos, math.sqrt(1 - cos * cos)]


@pytest.fixture
def check(monkeypatch):
    """Run the auto-extraction check on RESTATED; returns (reason, judged pairs, budget)."""

    def run(answers, *, whole=0.59, part=0.81, text=RESTATED, budget=None):
        asked: list[tuple[str, str]] = []
        queue = list(answers)

        async def judge(llm_config, pairs, budget):
            asked.extend(pairs)
            return [queue.pop(0) for _ in pairs]

        vectors = {PART: _at(part)}
        monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: vectors.get(t, _at(0.1)))
        monkeypatch.setattr(runner, "judge_pairs", judge)
        monkeypatch.setattr(
            lifecycle, "_entries", lambda ledger: [{"id": "f1", "text": FORGOTTEN, "embedding": [1.0, 0.0]}]
        )
        budget = budget or JudgeBudget()
        why = lifecycle._judged_forget_prepass({0: (text, _at(whole))}, None, object(), budget).get(0)
        return why, asked, budget

    return run


def test_check_parts_splits_one_sentence():
    assert check_parts(RESTATED) == [PART, "User was comparing the cost of filter coffee versus pods."]


def test_check_parts_gives_a_part_its_subject_back():
    parts = check_parts("User is planning a dinner on Friday, does not eat meat, and wants a place with parking.")
    assert "User does not eat meat" in parts
    assert "User wants a place with parking." in parts


@pytest.mark.parametrize("text", ["", "   ", None, "User likes jazz.", "User likes tea, ok"])
def test_check_parts_of_a_text_without_parts(text):
    assert len(check_parts(text)) <= 1


def test_check_parts_is_bounded():
    assert len(check_parts(", ".join(f"plays instrument number{c}" for c in "abcdefghijklm"))) == MAX_CHECK_PARTS


def test_a_part_close_to_a_forgotten_fact_is_judged_on_the_whole_text(check):
    why, asked, _ = check(["SUPERSET"])
    assert asked == [(FORGOTTEN, RESTATED)]
    assert why == "restates forgotten fact f1 (judge, part, cosine=0.81)"


@pytest.mark.parametrize("verdict", ["UPDATE", "RELATED", "UNRELATED"])
def test_a_new_value_or_another_fact_is_stored(check, verdict):
    assert check([verdict])[0] is None


def test_no_question_when_no_part_is_close(check):
    why, asked, _ = check([], part=0.5)
    assert why is None and asked == []


def test_the_whole_text_is_judged_once_when_it_is_close_itself(check):
    why, asked, _ = check(["RELATED"], whole=0.7)
    assert why is None and asked == [(FORGOTTEN, RESTATED)]


def test_no_answer_is_asked_once_more(check):
    why, asked, budget = check([None, "SAME"], whole=0.7)
    assert len(asked) == 2 and "restates forgotten fact f1" in why
    assert budget.fallback == 0


def test_two_missing_answers_count_as_one_fallback(check):
    why, asked, budget = check([None, None], whole=0.7)
    assert why is None and len(asked) == 2 and budget.fallback == 1


def test_only_one_second_question_per_cycle(check):
    budget = JudgeBudget()
    assert len(check([None, None], whole=0.7, budget=budget)[1]) == 2
    assert len(check([None], whole=0.7, budget=budget)[1]) == 1
    assert budget.fallback == 2


def test_a_used_up_call_cap_still_leaves_the_questions_about_parts(check):
    budget = JudgeBudget(max_calls=0)
    assert budget.reserve() is None
    assert len(check([None], whole=0.7, budget=budget)[1]) == 1
    assert len(check(["RELATED"], budget=budget)[1]) == 1
    assert (budget.max_calls, budget.cap_reason) == (0, "calls")


def test_no_parts_after_the_deadline(check):
    budget = JudgeBudget(cycle_budget_s=0)
    assert budget.reserve() is None
    assert check([], budget=budget)[1] == []


def test_check_parts_keeps_an_abbreviation_together():
    assert check_parts("User met Dr. Smith in 2019 and moved to Lisbon") == [
        "User met Dr. Smith in 2019", "User moved to Lisbon",
    ]


def test_an_embedding_failure_keeps_the_fact(check, monkeypatch):
    def run_with_broken_embedding():
        def broken(_):
            raise RuntimeError("no model")

        monkeypatch.setattr("totalreclaw.embedding.get_embedding", broken)
        return lifecycle._judged_by_parts(
            RESTATED, _at(0.59), [{"id": "f1", "text": FORGOTTEN, "embedding": [1.0, 0.0]}], object(), JudgeBudget()
        )

    assert run_with_broken_embedding() is None
