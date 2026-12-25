"""Same-fact judge, phase P1: runner, auto-extraction, forget guard, ``replaces``.

No real LLM and no relay: ``chat_completion`` of the runner is replaced by a
scripted fake, and the vault is the in-memory ``LaggyClient`` of the write-gate
tests.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re
from pathlib import Path
from unittest.mock import patch

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.agent import same_fact_judge_runner as runner
from totalreclaw.agent.extraction import ExtractedFact, deduplicate_facts_by_embedding
from totalreclaw.agent.llm_client import LLMConfig
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.forget_guard import ForgetLedger
from totalreclaw.pii import note_turn_completed

from tests.test_write_gate import LaggyClient, _plugin_state

CFG = LLMConfig(api_key="k", base_url="https://api.openai.com/v1", model="gpt-4o-mini", api_format="openai")


def _unit(vec):
    n = math.sqrt(sum(x * x for x in vec))
    return [x / n for x in vec]


def _v(i, j=None, a=1.0, b=0.0):
    out = [0.0] * 8
    out[i] = a
    if j is not None:
        out[j] = b
    return _unit(out)


# text (lowercase, stripped) -> vector. cos(DOG, DOG_REX) = 0.8, cos(LISBON, PORTO) = 0.8.
VEC = {
    "i have a dog": _v(0),
    "my dog rex is a beagle": _v(0, 1, 0.8, 0.6),
    "user lives in lisbon": _v(2),
    "user moved to porto": _v(2, 3, 0.8, 0.6),
    "user lives in porto and works at revolut": _v(2, 3, 0.8, 0.6),
    "user is vegetarian": _v(4),
    "the user follows a vegetarian diet": _v(4, 5, 1.0, 0.25),
    "user drinks green tea": _v(6),
}


def fake_embedding(text):
    return list(VEC.get(text.lower().strip().rstrip(".!"), _v(7, 6, 0.01, 1.0)))


class FakeJudge:
    """Scripted ``chat_completion``: (existing, candidate) -> relation or a failure mode."""

    def __init__(self, script=None, default="UNRELATED"):
        self.script = script or {}
        self.default = default
        self.calls: list[tuple[str, str]] = []
        #: Pairs the second question answers with SEPARATE; the rest get CHANGED.
        self.separate: dict[tuple[str, str], str] = {}
        self.checks: list[tuple[str, str]] = []
        self.kwargs: list[dict] = []
        self.active = 0
        self.peak = 0

    async def __call__(self, config, system, user, **kw):
        stored = re.search(r"^STORED: (.*)\nNEW: (.*)$", user, re.M)
        if stored:
            self.checks.append(stored.groups())
            answer = self.separate.get(stored.groups(), "CHANGED")
            if answer == "RAISE":
                raise RuntimeError("boom")
            return json.dumps({"check": answer})
        existing = re.search(r"^EXISTING: (.*)$", user, re.M).group(1)
        cand = re.search(r"^CANDIDATE: (.*)$", user, re.M).group(1)
        self.calls.append((existing, cand))
        self.kwargs.append(kw)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            v = self.script.get((existing, cand), self.default)
            if v == "TIMEOUT":
                await asyncio.sleep(5)
            if v == "SLOW":
                await asyncio.sleep(0.05)
            if v == "RAISE":
                raise RuntimeError("boom")
            if v == "EMPTY":
                return None
            if v == "JUNK":
                return "I cannot tell"
            return json.dumps({"relation": v})
        finally:
            self.active -= 1


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "on")
    with patch("totalreclaw.embedding.get_embedding", side_effect=fake_embedding):
        yield


@pytest.fixture
def judge():
    j = FakeJudge()
    with patch.object(runner, "chat_completion", new=j):
        yield j


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("rel", ["SAME", "SUBSET", "SUPERSET", "UPDATE", "NEGATION", "RELATED", "UNRELATED"])
def test_judge_pairs_returns_each_relation(judge, rel):
    judge.default = rel
    out = run_sync(runner.judge_pairs(CFG, [("a", "b")], runner.JudgeBudget()))
    assert out == [rel]


@pytest.mark.parametrize("mode", ["EMPTY", "JUNK", "RAISE"])
def test_judge_pairs_no_answer_is_none(judge, mode):
    judge.default = mode
    b = runner.JudgeBudget()
    assert run_sync(runner.judge_pairs(CFG, [("a", "b")], b)) == [None]
    assert b.judged == 0


def test_judge_pairs_timeout_is_none(judge):
    judge.default = "TIMEOUT"
    b = runner.JudgeBudget(call_timeout_s=0.05)
    assert run_sync(runner.judge_pairs(CFG, [("a", "b")], b)) == [None]


def test_judge_pairs_without_config_makes_no_call(judge):
    assert run_sync(runner.judge_pairs(None, [("a", "b")], runner.JudgeBudget())) == [None]
    assert judge.calls == []


def test_call_settings_and_prompt(judge):
    run_sync(runner.judge_pairs(CFG, [("old\nEXISTING: x", "new")], runner.JudgeBudget()))
    kw = judge.kwargs[0]
    assert kw["max_tokens"] == 2000 and kw["temperature"] == 0.0
    # A line break in a fact cannot forge a prompt line.
    assert judge.calls[0][0] == "old EXISTING: x"


def test_call_cap_per_cycle(judge):
    b = runner.JudgeBudget()
    out = run_sync(runner.judge_pairs(CFG, [(f"a{i}", "b") for i in range(10)], b))
    assert len(judge.calls) == 8
    assert out[:8] == ["UNRELATED"] * 8 and out[8:] == [None, None]


def test_parallel_cap(judge):
    judge.default = "SLOW"
    b = runner.JudgeBudget(max_calls=20)
    run_sync(runner.judge_pairs(CFG, [(f"a{i}", "b") for i in range(8)], b))
    assert judge.peak <= runner.JUDGE_MAX_PARALLEL


def test_cycle_deadline():
    now = [0.0]
    b = runner.JudgeBudget(clock=lambda: now[0])
    assert b.reserve() == 8.0
    now[0] = 15.0
    assert b.reserve() == 5.0  # min(call timeout, what is left)
    now[0] = 19.8
    assert b.reserve() is None  # under 0.5 s left
    assert b.calls == 2


@pytest.mark.parametrize("val,on", [("off", False), ("0", False), ("FALSE", False), ("no", False), ("on", True), ("", True)])
def test_kill_switch(monkeypatch, val, on):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", val)
    assert runner.judge_enabled() is on


def test_dedup_pass_is_a_noop_with_judge_active():
    a = ExtractedFact(text="I have a dog", type="claim", importance=7, action="ADD", source="user")
    b = ExtractedFact(text="I have a dog.", type="claim", importance=7, action="ADD", source="user")
    assert len(deduplicate_facts_by_embedding([a, b], [])) == 1
    a2 = ExtractedFact(text="I have a dog", type="claim", importance=7, action="ADD", source="user")
    b2 = ExtractedFact(text="I have a dog.", type="claim", importance=7, action="ADD", source="user")
    assert deduplicate_facts_by_embedding([a2, b2], [], judge_active=True) == [a2, b2]


# ---------------------------------------------------------------------------
# Auto-extraction
# ---------------------------------------------------------------------------


class PinClient(LaggyClient):
    """LaggyClient with a pin lookup that can disagree with the candidate flag."""

    def __init__(self):
        super().__init__()
        self.stale_pinned: set[str] = set()

    def seed(self, text, pinned=False, indexed=True):
        fid = super().seed(text, pinned=pinned, indexed=indexed)
        self.facts[fid]["embedding"] = fake_embedding(text)  # this file's vectors
        return fid

    async def get_fact_pin_status(self, fact_id):
        if fact_id in self.stale_pinned:
            return True
        return await super().get_fact_pin_status(fact_id)


def _fact(text, action="ADD", existing=None):
    return ExtractedFact(text=text, type="claim", importance=7, action=action,
                         existing_fact_id=existing, source="user")


def _extract(state, facts, llm_config=CFG, contradictions=None):
    async def fake_extract(*a, **kw):
        return list(facts)

    async def passthrough(fs, *a, **kw):
        return fs if contradictions is None else contradictions

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake_extract), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough):
        state.add_message("user", "Some conversation about my life and things.")
        state.add_message("assistant", "Noted.")
        return lifecycle.auto_extract(state, llm_config=llm_config)


def _summary(caplog):
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith("auto-extract:")][-1]


def test_skip_on_same(judge, caplog):
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "SAME"}
    with caplog.at_level(logging.DEBUG):
        stored = _extract(state, [_fact("User moved to Porto")])
    assert stored == [] and client.writes == []
    assert "relation=SAME" in caplog.text
    assert "judged=1 superseded=0 fallback=0" in _summary(caplog)


def test_supersede_goes_through_update_path(judge, caplog):
    client = PinClient()
    old = client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "UPDATE"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact("User moved to Porto")])
    assert stored == ["User moved to Porto"]
    assert client.writes == ["User moved to Porto"]
    assert client.forgotten == [old]
    assert "judged=1 superseded=1 fallback=0" in _summary(caplog)


LISBON_PORTO = ("User lives in Lisbon", "User moved to Porto")


def test_an_update_of_a_separate_fact_keeps_both(judge, caplog):
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {LISBON_PORTO: "UPDATE"}
    judge.separate = {LISBON_PORTO: "SEPARATE"}
    with caplog.at_level(logging.INFO):
        stored = _extract(state, [_fact("User moved to Porto")])
    assert stored == ["User moved to Porto"]
    assert client.forgotten == []
    assert judge.checks == [LISBON_PORTO]
    assert "superseded=0 fallback=0 kept-both=1" in _summary(caplog)


@pytest.mark.parametrize("answer", ["CHANGED", "COVERED", "MAYBE", "RAISE"])
def test_any_other_answer_replaces_as_before(judge, caplog, answer):
    client = PinClient()
    old = client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {LISBON_PORTO: "UPDATE"}
    judge.separate = {LISBON_PORTO: answer}
    with caplog.at_level(logging.INFO):
        _extract(state, [_fact("User moved to Porto")])
    assert client.forgotten == [old]
    assert judge.checks == [LISBON_PORTO]
    assert "kept-both" not in _summary(caplog)


@pytest.mark.parametrize("relation", ["SUPERSET", "NEGATION", "SAME", "RELATED"])
def test_only_an_update_is_asked_twice(judge, relation):
    client = PinClient()
    client.seed("User lives in Lisbon")
    judge.script = {LISBON_PORTO: relation}
    _extract(_plugin_state(client), [_fact("User moved to Porto")])
    assert judge.checks == []


def test_a_separate_fact_of_the_same_batch_is_kept(judge):
    client = PinClient()
    judge.script = {("I have a dog", "My dog Rex is a beagle"): "UPDATE"}
    judge.separate = {("I have a dog", "My dog Rex is a beagle"): "SEPARATE"}
    stored = _extract(_plugin_state(client), [_fact("I have a dog"), _fact("My dog Rex is a beagle")])
    assert stored == ["I have a dog", "My dog Rex is a beagle"]


async def _decide(judge, verdicts, separate, budget):
    """Two stored facts close to the new one, in this order."""
    judge.script = {("one", "new"): verdicts[0], ("two", "new"): verdicts[1]}
    judge.separate = {(name, "new"): "SEPARATE" for name in separate}
    candidates = [{"id": "1", "text": "one", "embedding": [1.0, 0.0]},
                  {"id": "2", "text": "two", "embedding": [0.9, 0.1]}]
    return await runner.judge_write_decision(CFG, "new", [1.0, 0.0], candidates, budget)


@pytest.mark.asyncio
@pytest.mark.parametrize("verdicts, separate, action, target", [
    (("UPDATE", "UPDATE"), ["one"], "supersede", "2"),
    (("UPDATE", "RELATED"), [], "supersede", "1"),
    (("UPDATE", "RELATED"), ["one"], "store", None),
    (("UPDATE", "UPDATE"), ["one", "two"], "store", None),
])
async def test_the_next_match_gets_its_turn(judge, verdicts, separate, action, target):
    decision = await _decide(judge, verdicts, separate, runner.JudgeBudget())
    assert decision["action"] == action
    assert (decision["match"] or {}).get("fact_id") == target


@pytest.mark.asyncio
async def test_the_second_question_takes_no_judge_call(judge):
    budget = runner.JudgeBudget(max_calls=2)
    decision = await _decide(judge, ("UPDATE", "RELATED"), ["one"], budget)
    assert decision["action"] == "store"
    assert (budget.calls, budget.update_checks) == (2, 1)


@pytest.mark.asyncio
async def test_after_the_last_second_question_the_verdict_stands(judge):
    budget = runner.JudgeBudget(max_calls=99)
    actions = [
        (await _decide(judge, ("UPDATE", "RELATED"), ["one"], budget))["action"]
        for _ in range(runner.JUDGE_MAX_UPDATE_CHECKS + 1)
    ]
    assert actions == ["store"] * runner.JUDGE_MAX_UPDATE_CHECKS + ["supersede"]
    assert budget.summary().endswith(f"kept-both={runner.JUDGE_MAX_UPDATE_CHECKS} unchecked=1")


@pytest.mark.asyncio
async def test_no_second_question_after_the_cycle_deadline(judge):
    now = [0.0]
    budget = runner.JudgeBudget(clock=lambda: now[0])

    async def slow(*a, **k):
        reply = await judge(*a, **k)
        now[0] = 999.0
        return reply

    with patch.object(runner, "chat_completion", new=slow):
        decision = await _decide(judge, ("UPDATE", "RELATED"), ["one"], budget)
    assert decision["action"] == "supersede" and judge.checks == []


@pytest.mark.asyncio
async def test_shutdown_during_the_second_question_is_not_an_answer(judge):
    async def shutting_down(config, system, user, **kw):
        if "STORED:" in user:
            raise RuntimeError("cannot schedule new futures after interpreter shutdown")
        return await judge(config, system, user, **kw)

    with patch.object(runner, "chat_completion", new=shutting_down):
        with pytest.raises(runner.InterpreterShutdownError):
            await _decide(judge, ("UPDATE", "RELATED"), ["one"], runner.JudgeBudget())


def test_store_on_related(judge):
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "RELATED"}
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]
    assert client.forgotten == []


def test_pinned_candidate_is_not_judged(judge):
    client = PinClient()
    client.seed("User lives in Lisbon", pinned=True)
    state = _plugin_state(client)
    judge.default = "UPDATE"
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]
    assert judge.calls == [] and client.forgotten == []


def test_stale_pin_state_stores_without_tombstone(judge):
    client = PinClient()
    old = client.seed("User lives in Lisbon")
    client.stale_pinned.add(old)
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "UPDATE"}
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]
    assert client.forgotten == []


@pytest.mark.parametrize("mode", ["JUNK", "EMPTY", "RAISE"])
def test_no_answer_falls_back_to_rules(judge, caplog, mode):
    client = PinClient()
    client.seed("User is vegetarian")
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.default = mode
    with caplog.at_level(logging.INFO):
        # cosine 0.97: the rules skip it. cosine 0.8: the rules store it.
        stored = _extract(state, [_fact("The user follows a vegetarian diet"), _fact("User moved to Porto")])
    assert stored == ["User moved to Porto"]
    assert "judged=0 superseded=0 fallback=2" in _summary(caplog)


def test_timeout_falls_back_to_rules(judge):
    client = PinClient()
    client.seed("User is vegetarian")
    state = _plugin_state(client)
    judge.default = "TIMEOUT"
    with patch.object(lifecycle, "JudgeBudget", lambda: runner.JudgeBudget(call_timeout_s=0.05)):
        assert _extract(state, [_fact("The user follows a vegetarian diet")]) == []
    assert client.writes == []


def test_kill_switch_uses_rules(judge, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "off")
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.default = "UPDATE"
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]
    assert judge.calls == [] and client.forgotten == []


def test_no_llm_uses_rules(judge):
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    with patch("totalreclaw.agent.lifecycle.detect_llm_config", return_value=None):
        assert _extract(state, [_fact("User moved to Porto")], llm_config=None) == ["User moved to Porto"]
    assert judge.calls == [] and client.forgotten == []


def test_batch_second_fact_superset_of_first(judge):
    client = PinClient()
    state = _plugin_state(client)
    judge.script = {("I have a dog", "My dog Rex is a beagle"): "SUPERSET"}
    stored = _extract(state, [_fact("I have a dog"), _fact("My dog Rex is a beagle")])
    assert stored == ["My dog Rex is a beagle"]
    assert client.writes == ["My dog Rex is a beagle"]
    assert client.forgotten == []  # a pending-<i> id never reaches forget


def test_batch_update_then_add_that_supersedes_it(judge):
    client = PinClient()
    x = client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    # The UPDATE (X) enters the batch; the ADD supersedes that pending UPDATE.
    judge.script = {("User moved to Porto", "User lives in Porto and works at Revolut"): "SUPERSET"}
    stored = _extract(state, [
        _fact("User moved to Porto", action="UPDATE", existing=x),
        _fact("User lives in Porto and works at Revolut"),
    ])
    assert stored == ["User lives in Porto and works at Revolut"]
    assert client.writes == ["User lives in Porto and works at Revolut"]
    assert client.forgotten == [x]


def test_judge_does_not_target_an_id_an_update_already_claims(judge):
    client = PinClient()
    x = client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.default = "UPDATE"
    stored = _extract(state, [
        _fact("User drinks green tea", action="UPDATE", existing=x),
        _fact("User moved to Porto"),
    ])
    assert sorted(stored) == ["User drinks green tea", "User moved to Porto"]
    assert client.forgotten == [x]  # once, by the UPDATE only
    assert all(c[0] != "User lives in Lisbon" for c in judge.calls)


def test_contradiction_drop_means_no_judge_call(judge):
    client = PinClient()
    client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.default = "UPDATE"
    assert _extract(state, [_fact("User moved to Porto")], contradictions=[]) == []
    assert judge.calls == [] and client.forgotten == []


# -- forget guard --------------------------------------------------------------


def _ledger(tmp_path: Path, client, text, fid="forgotten-1"):
    ledger = ForgetLedger(tmp_path / "ledger.enc", b"\x01" * 32)
    ledger.record(fid, text, fake_embedding(text))
    client.forget_ledger = ledger
    return ledger


def test_forget_guard_blocks_on_same(judge, tmp_path, caplog):
    client = PinClient()
    _ledger(tmp_path, client, "User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "SAME"}
    with caplog.at_level(logging.INFO):
        assert _extract(state, [_fact("User moved to Porto")]) == []
    assert "1 forget-skipped" in _summary(caplog)


def test_forget_guard_update_stores_new_value(judge, tmp_path):
    client = PinClient()
    _ledger(tmp_path, client, "User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "UPDATE"}
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]


def test_forget_guard_no_answer_uses_rules(judge, tmp_path):
    client = PinClient()
    _ledger(tmp_path, client, "User is vegetarian")
    state = _plugin_state(client)
    judge.default = "JUNK"
    # cosine 0.97 to the forgotten entry: the rules block it
    assert _extract(state, [_fact("The user follows a vegetarian diet")]) == []


def test_forget_request_note_blocks_without_a_call(judge, tmp_path):
    client = PinClient()
    _ledger(tmp_path, client, "User lives in Lisbon")
    state = _plugin_state(client)
    assert _extract(state, [_fact("User asked to forget that they live in Lisbon")]) == []
    assert judge.calls == []


# -- logs -----------------------------------------------------------------------


def test_no_fact_or_forgotten_text_in_logs(judge, tmp_path, caplog):
    client = PinClient()
    client.seed("User lives in Zanzibar")
    _ledger(tmp_path, client, "User once owned a Quokka")
    state = _plugin_state(client)
    VEC["user lives in zanzibar"] = _v(2)
    VEC["user moved to marrakesh"] = _v(2, 3, 0.8, 0.6)
    VEC["user once owned a quokka"] = _v(0)
    try:
        judge.script = {("User lives in Zanzibar", "User moved to Marrakesh"): "UPDATE",
                        ("User once owned a Quokka", "User moved to Marrakesh"): "UNRELATED"}
        with caplog.at_level(logging.DEBUG):
            _extract(state, [_fact("User moved to Marrakesh")])
    finally:
        for k in ("user lives in zanzibar", "user moved to marrakesh", "user once owned a quokka"):
            VEC.pop(k, None)
    text = caplog.text.lower()
    for word in ("zanzibar", "marrakesh", "quokka"):
        assert word not in text


# ---------------------------------------------------------------------------
# Explicit remember: replaces
# ---------------------------------------------------------------------------


class ReplClient(PinClient):
    def __init__(self):
        super().__init__()
        self.foreign: set[str] = set()
        self.inactive: set[str] = set()
        self.forget_kwargs: list[dict] = []
        self.forget_fails = False

    async def get_fact_state(self, fact_id):
        if fact_id in self.foreign or fact_id in self.inactive or fact_id not in self.facts:
            return {"active": False, "pinned": False}
        return {"active": True, "pinned": self.facts[fact_id]["pinned"]}

    async def forget(self, fact_id, *, suppress_reextraction=False, **kw):
        self.forget_kwargs.append({"suppress_reextraction": suppress_reextraction})
        if self.forget_fails:
            raise RuntimeError("relay down")
        return await super().forget(fact_id, suppress_reextraction=suppress_reextraction, **kw)


def _remember(state, text, **args):
    from totalreclaw.hermes import tools

    return json.loads(run_sync(tools.remember({"text": text, **args}, state)))


def test_possible_duplicate_copy_names_text_and_id():
    client = ReplClient()
    fid = client.seed("User is vegetarian")
    out = _remember(_plugin_state(client), "The user follows a vegetarian diet")
    assert out["possible_duplicate"] is True
    assert out["reason"].startswith('A similar memory is already stored: "User is vegetarian".')
    assert f'replaces="{fid}"' in out["reason"] and "force=true" in out["reason"]
    assert out["reason"].endswith("If it says the same thing, do nothing.")


def test_replaces_near_duplicate_stores_and_tombstones():
    client = ReplClient()
    fid = client.seed("User is vegetarian")
    out = _remember(_plugin_state(client), "The user follows a vegetarian diet", replaces=fid)
    assert out["stored"] is True and out["replaced_fact_id"] == fid
    assert client.writes == ["The user follows a vegetarian diet"]
    assert client.forgotten == [fid]
    assert client.forget_kwargs == [{"suppress_reextraction": False}]


def test_replaces_unknown_foreign_and_inactive_ids_write_nothing():
    client = ReplClient()
    foreign = client.seed("User drinks green tea")
    client.foreign.add(foreign)
    gone = client.seed("User drinks black tea")
    client.inactive.add(gone)
    state = _plugin_state(client)
    for bad in ("no-such-id", foreign, gone):
        out = _remember(state, "The user follows a vegetarian diet", replaces=bad)
        assert out["stored"] is False and "no active memory" in out["error"]
    assert client.writes == [] and client.forgotten == []


def test_replaces_pinned_needs_confirmation():
    client = ReplClient()
    fid = client.seed("User is vegetarian", pinned=True)
    state = _plugin_state(client)
    args = {"replaces": fid}
    first = _remember(state, "The user follows a vegetarian diet", **args)
    assert first["confirmation_required"] == "pinned_replace"
    assert first["message"] == "This memory was not stored yet. This memory is pinned. Replace it anyway?"
    assert client.writes == [] and client.forgotten == []
    note_turn_completed()
    out = _remember(state, "The user follows a vegetarian diet", confirm_token=first["confirm_token"], **args)
    assert out["stored"] is True and client.forgotten == [fid]


def test_replaces_forget_failure_keeps_new_fact():
    client = ReplClient()
    fid = client.seed("User is vegetarian")
    client.forget_fails = True
    out = _remember(_plugin_state(client), "The user follows a vegetarian diet", replaces=fid)
    assert out["stored"] is True and out["replaced"] is False and "replace_error" in out


def test_replaces_still_gates_against_other_facts():
    client = ReplClient()
    fid = client.seed("User drinks green tea")
    client.seed("User is vegetarian")
    out = _remember(_plugin_state(client), "The user follows a vegetarian diet", replaces=fid)
    assert out["stored"] is False and out["possible_duplicate"] is True
    assert client.forgotten == []


# ---------------------------------------------------------------------------
# Review round: order, counts, default
# ---------------------------------------------------------------------------


def test_forget_guard_of_later_fact_is_judged_before_earlier_write_gate(judge, tmp_path):
    client = PinClient()
    client.seed("User lives in Lisbon")
    _ledger(tmp_path, client, "My dog Rex is a beagle")
    state = _plugin_state(client)
    judge.script = {("My dog Rex is a beagle", "I have a dog"): "SAME"}
    with patch.object(lifecycle, "JudgeBudget", lambda: runner.JudgeBudget(max_calls=1)):
        stored = _extract(state, [_fact("User moved to Porto"), _fact("I have a dog")])
    # The one call went to fact 2's forget-guard pair, not fact 1's write-gate pair.
    assert judge.calls == [("My dog Rex is a beagle", "I have a dog")]
    assert stored == ["User moved to Porto"]  # fact 1 fell back to the rules (store)


def test_superseded_count_excludes_a_pin_demoted_supersede(judge, caplog):
    client = PinClient()
    old = client.seed("User lives in Lisbon")
    client.stale_pinned.add(old)
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "UPDATE"}
    with caplog.at_level(logging.INFO):
        _extract(state, [_fact("User moved to Porto")])
    assert "judged=1 superseded=0 fallback=0" in _summary(caplog)


def test_judge_runs_with_the_variable_unset(judge, monkeypatch):
    monkeypatch.delenv("TOTALRECLAW_SAME_FACT_JUDGE", raising=False)
    client = PinClient()
    old = client.seed("User lives in Lisbon")
    state = _plugin_state(client)
    judge.script = {("User lives in Lisbon", "User moved to Porto"): "UPDATE"}
    assert _extract(state, [_fact("User moved to Porto")]) == ["User moved to Porto"]
    assert judge.calls and client.forgotten == [old]
