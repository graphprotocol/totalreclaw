"""The questions about sentence parts take no judge call from the other forget
questions: they come after them, with a small limit of their own."""
from __future__ import annotations

import math
from unittest.mock import patch

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.agent.llm_client import LLMConfig
from totalreclaw.forget_guard import check_parts

from .test_forget_sticks_605 import env, _extract_returning  # noqa: F401

FORGOTTEN = "User always has a flat white in the morning, before work."
REWORDED = "Each day begins with a flat white for the user"
ORDINARY = [
    f"User goes to the {place} in the week, and is reading a long book about {topic}"
    for place, topic in zip(
        "gym pool library market station museum garden office harbour bakery".split(),
        "rivers maps glass bees tides clocks salt paper stars wool".split(),
    )
]


def _at(cos: float, other: int) -> list[float]:
    v = [0.0] * 640
    v[0], v[other] = cos, math.sqrt(1 - cos * cos)
    return v


def test_ordinary_facts_with_close_parts_leave_the_calls_for_a_reworded_one(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    monkeypatch.setenv(runner.KILL_SWITCH_ENV, "on")
    parts = {p for text in ORDINARY for p in check_parts(text)}
    assert len(parts) == 2 * len(ORDINARY)
    firsts = {check_parts(text)[0] for text in ORDINARY}
    client.forget_ledger.record("s1", FORGOTTEN, _at(1.0, 1))

    others: dict[str, int] = {}

    def embed(text):
        if text in firsts:
            return _at(0.8, 2 + sorted(firsts).index(text))
        if text == REWORDED:
            return _at(0.7, 100)
        return _at(0.1, others.setdefault(text, 200 + len(others)))  # far from each other

    asked = []

    async def judge(llm_config, existing, candidate, timeout, gate):
        asked.append(candidate)
        return "SAME" if candidate == REWORDED else "UNRELATED"

    state.add_message("user", "about my week")
    state.add_message("assistant", "Noted.")
    with _extract_returning([(t, "claim") for t in [*ORDINARY, REWORDED]]), \
            patch("totalreclaw.embedding.get_embedding", new=embed), \
            patch.object(runner, "_judge_one", new=judge):
        lifecycle.auto_extract(state, mode="turn", llm_config=LLMConfig(
            api_key="k", base_url="http://localhost", model="m", api_format="openai",
        ))
    stored = [f["text"] for fid, f in vault.facts.items() if fid.startswith("new-")]
    assert REWORDED not in stored and sorted(stored) == sorted(ORDINARY)
    # REWORDED used one of the 8 calls: the parts get the other 7.
    assert asked[0] == REWORDED and len(asked) == runner.JUDGE_MAX_CALLS_PER_CYCLE


def _prepass(monkeypatch, items, parts, budget, answer):
    """The forget check of *items* with the real budget; *parts* maps a text to
    how close its first part is to the forgotten fact. Returns why, asked."""
    asked: list[str] = []

    async def judge(llm_config, existing, candidate, timeout, gate):
        asked.append(candidate)
        return answer(candidate)

    firsts = {check_parts(t)[0]: cos for t, cos in parts.items()}
    monkeypatch.setattr(
        "totalreclaw.embedding.get_embedding", lambda t: _at(firsts.get(t, 0.1), 2))
    monkeypatch.setattr(runner, "_judge_one", judge)
    monkeypatch.setattr(
        lifecycle, "_entries",
        lambda ledger: [{"id": "f1", "text": FORGOTTEN, "embedding": _at(1.0, 1)}])
    whole = {i: (t, _at(0.1, 3)) for i, t in enumerate(items)}
    return lifecycle._judged_forget_prepass(whole, None, object(), budget), asked


def test_the_closest_parts_are_asked_first_and_the_rest_is_counted(monkeypatch, caplog):
    cos = {t: 0.70 + i / 100 for i, t in enumerate(ORDINARY)}
    budget = runner.JudgeBudget()
    with caplog.at_level("INFO"):
        why, asked = _prepass(monkeypatch, ORDINARY, cos, budget, lambda c: "UNRELATED")
    assert why == {} and asked == list(reversed(ORDINARY[2:]))
    assert budget.parts_unchecked == 2 and "parts-unchecked=2" in budget.summary()
    assert budget.calls == 0
    lines = [r.getMessage() for r in caplog.records if "sentence parts" in r.getMessage()]
    assert len(lines) == 1 and "2 fact(s)" in lines[0]
    assert not any(t[:20] in caplog.text for t in [FORGOTTEN, *ORDINARY])


def test_no_question_about_parts_when_little_time_is_left(monkeypatch):
    now = [0.0]
    budget = runner.JudgeBudget(clock=lambda: now[0])
    assert budget.reserve()  # the cycle's time starts
    now[0] = runner.JUDGE_CYCLE_BUDGET_S - runner.JUDGE_PART_RESERVE_S + 1
    why, asked = _prepass(monkeypatch, ORDINARY[:1], {ORDINARY[0]: 0.8}, budget, lambda c: "SAME")
    assert why == {} and asked == [] and budget.parts_unchecked == 1
    assert budget.reserve(), "the later questions still get a call"


def test_the_small_cap_holds_when_the_main_calls_are_used(monkeypatch):
    budget = runner.JudgeBudget()
    for _ in range(runner.JUDGE_MAX_CALLS_PER_CYCLE - 1):
        assert budget.reserve()
    cos = {t: 0.70 + i / 100 for i, t in enumerate(ORDINARY[:6])}
    _why, asked = _prepass(monkeypatch, ORDINARY[:6], cos, budget, lambda c: "UNRELATED")
    assert len(asked) == runner.JUDGE_MAX_PART_CALLS


def test_a_part_question_leaves_the_reserve_to_the_later_ones():
    now = [0.0]
    budget = runner.JudgeBudget(clock=lambda: now[0])
    assert budget.reserve()
    now[0] = runner.JUDGE_CYCLE_BUDGET_S - runner.JUDGE_PART_RESERVE_S - 4
    with budget.part_calls():
        assert budget.reserve() == pytest.approx(min(4, budget.call_timeout_s))


def test_parts_are_not_embedded_when_no_question_can_follow(monkeypatch):
    now = [0.0]
    budget = runner.JudgeBudget(clock=lambda: now[0])
    assert budget.reserve()
    now[0] = runner.JUDGE_CYCLE_BUDGET_S - runner.JUDGE_PART_RESERVE_S + 0.5
    monkeypatch.setattr(lifecycle, "_close_parts", lambda *a: pytest.fail("embedded"))
    why, asked = _prepass(monkeypatch, ORDINARY[:2], {ORDINARY[0]: 0.8}, budget, lambda c: "SAME")
    assert why == {} and asked == [] and budget.parts_unchecked == 2


def test_a_blocked_fact_gets_no_question_about_its_parts(monkeypatch):
    monkeypatch.setattr(
        lifecycle, "_judged_restates_forgotten",
        lambda t, *a: "restates forgotten fact f1" if t == ORDINARY[0] else None)
    cos = {t: 0.8 for t in ORDINARY[:2]}
    why, asked = _prepass(monkeypatch, ORDINARY[:2], cos, runner.JudgeBudget(), lambda c: "UNRELATED")
    assert list(why) == [0] and asked == [ORDINARY[1]]


def test_one_failing_fact_does_not_end_the_check_of_the_others(monkeypatch):
    def check(text, *a):
        if text == ORDINARY[0]:
            raise ValueError("x")
        return "restates forgotten fact f1"

    monkeypatch.setattr(lifecycle, "_judged_restates_forgotten", check)
    why, _ = _prepass(monkeypatch, ORDINARY[:3], {}, runner.JudgeBudget(), lambda c: "UNRELATED")
    assert list(why) == [1, 2]


def test_an_update_that_restates_a_forgotten_fact_is_not_written(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    monkeypatch.setenv(runner.KILL_SWITCH_ENV, "on")
    client.forget_ledger.record("s1", FORGOTTEN, _at(1.0, 1))

    async def judge(llm_config, existing, candidate, timeout, gate):
        return "SAME" if candidate == REWORDED else "UNRELATED"

    state.add_message("user", "about my week")
    state.add_message("assistant", "Noted.")
    update = ExtractedFact(
        text=REWORDED, type="claim", importance=8, action="UPDATE", existing_fact_id="old-1")

    async def extract(*a, outcome=None, **k):
        if outcome is not None:
            outcome["llm"] = "ok"
        return [update]

    with patch.object(lifecycle, "extract_facts_llm", new=extract), \
            patch("totalreclaw.embedding.get_embedding", new=lambda t: _at(0.7, 100)), \
            patch.object(runner, "_judge_one", new=judge):
        lifecycle.auto_extract(state, mode="turn", llm_config=LLMConfig(
            api_key="k", base_url="http://localhost", model="m", api_format="openai",
        ))
    assert REWORDED not in [f["text"] for f in vault.facts.values()]


@pytest.mark.parametrize("elapsed, timeout", [(8.0, 4.0), (10.0, 3.0), (12.0, 3.0)])
def test_a_part_question_starts_while_the_reserve_is_whole(elapsed, timeout):
    now = [0.0]
    budget = runner.JudgeBudget(clock=lambda: now[0])
    assert budget.reserve()
    now[0] = elapsed
    assert budget.has_part_time()
    with budget.part_calls():
        assert budget.reserve() == pytest.approx(timeout)


def test_a_part_question_with_no_answer_is_counted(monkeypatch):
    budget = runner.JudgeBudget()
    why, asked = _prepass(monkeypatch, ORDINARY[:2], {t: 0.8 for t in ORDINARY[:2]},
                          budget, lambda c: None)
    assert why == {} and asked and budget.parts_unchecked == 2
