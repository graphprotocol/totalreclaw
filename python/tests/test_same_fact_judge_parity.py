"""Same-fact judge cross-language parity (PyO3 + pure-Python fallback).

Loads ``tests/parity/fixtures/same-fact-judge-v1.json`` (written by
``tests/parity/fixtures/generate-same-fact-judge-v1.py``). The Rust side is
``rust/totalreclaw-core/src/same_fact_judge.rs::tests::parity_fixture_vectors``;
the WASM side is ``tests/parity/same-fact-judge-parity.test.ts``. The pure-Python
port in ``totalreclaw.same_fact_judge`` (used when the installed core predates
the functions) must give the same answers as core.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import totalreclaw_core
from totalreclaw import same_fact_judge as sfj

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "tests" / "parity" / "fixtures" / "same-fact-judge-v1.json")
    .read_text(encoding="utf-8")
)
HAS_CORE = all(
    hasattr(totalreclaw_core, n)
    for n in ("judge_prompt", "parse_judge_answer", "plan_judged_write", "resolve_judged_write",
              "plan_forget_judge", "resolve_forget_judge")
)
needs_core = pytest.mark.skipif(not HAS_CORE, reason="installed totalreclaw_core predates the same-fact judge")


def _same(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) < 1e-6
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return a == b


def _ids(cases, key="name"):
    return [c[key] if key in c else repr(c["raw"]) for c in cases]


def test_constants_match_fixture():
    k = FIXTURE["constants"]
    assert k["judge_floor_write"] == sfj.JUDGE_FLOOR_WRITE
    assert k["judge_floor_forget"] == sfj.JUDGE_FLOOR_FORGET
    assert k["judge_max_pairs_per_fact"] == sfj.JUDGE_MAX_PAIRS_PER_FACT
    assert FIXTURE["relations"] == list(sfj.RELATIONS)


# ---- implementations under test: (label, module-level callables) ----

PY = {
    "prompt": lambda c: sfj._py_judge_prompt(c["existing"], c["candidate"]),
    "parse": lambda raw: sfj._py_parse_judge_answer(raw),
    "plan_write": lambda c: sfj._py_plan_judged_write(
        c["text"], [float(x) for x in c["embedding"] or []], sfj._candidates_for_judge(c["candidates"])),
    "resolve_write": lambda c: sfj._py_resolve_judged_write(c["text"], c["plan"], c["verdicts"]),
    "plan_forget": lambda c: sfj._py_plan_forget_judge(
        c["text"], [float(x) for x in c["embedding"] or []], sfj._clean_entries(c["entries"])),
    "resolve_forget": lambda c: sfj._py_resolve_forget_judge(c["plan"], c["verdicts"]),
}
CORE = {
    "prompt": lambda c: json.loads(totalreclaw_core.judge_prompt(c["existing"], c["candidate"])),
    "parse": lambda raw: json.loads(totalreclaw_core.parse_judge_answer(raw)),
    "plan_write": lambda c: json.loads(totalreclaw_core.plan_judged_write(
        c["text"], json.dumps(c["embedding"]), json.dumps(c["candidates"]))),
    "resolve_write": lambda c: json.loads(totalreclaw_core.resolve_judged_write(
        c["text"], json.dumps(c["plan"]), json.dumps(c["verdicts"]))),
    "plan_forget": lambda c: json.loads(totalreclaw_core.plan_forget_judge(
        c["text"], json.dumps(c["embedding"]), json.dumps(c["entries"]))),
    "resolve_forget": lambda c: json.loads(totalreclaw_core.resolve_forget_judge(
        json.dumps(c["plan"]), json.dumps(c["verdicts"]))),
}
# The public wrappers pick core when present, else the port; both paths must agree.
PUBLIC = {
    "prompt": lambda c: sfj.judge_prompt(c["existing"], c["candidate"]),
    "parse": lambda raw: sfj.parse_judge_answer(raw),
    "plan_write": lambda c: sfj.plan_judged_write(c["text"], c["embedding"], c["candidates"]),
    "resolve_write": lambda c: sfj.resolve_judged_write(c["text"], c["plan"], c["verdicts"]),
    "plan_forget": lambda c: sfj.plan_forget_judge(c["text"], c["embedding"], c["entries"]),
    "resolve_forget": lambda c: sfj.resolve_forget_judge(c["plan"], c["verdicts"]),
}

SECTIONS = ("prompt", "plan_write", "resolve_write", "plan_forget", "resolve_forget")


def _expected(section, case):
    if section == "prompt":
        return {"system": case["system"], "user": case["user"]}
    return case["expected"]


@pytest.mark.parametrize("section", SECTIONS)
@pytest.mark.parametrize("impl", ["python_fallback", "public_wrapper"])
def test_sections(section, impl):
    fn = (PY if impl == "python_fallback" else PUBLIC)[section]
    for case in FIXTURE[section]:
        got = fn(case)
        assert _same(got, _expected(section, case)), (section, case["name"], got)


@pytest.mark.parametrize("impl", ["python_fallback", "public_wrapper"])
def test_parse(impl):
    fn = (PY if impl == "python_fallback" else PUBLIC)["parse"]
    for case in FIXTURE["parse"]:
        assert fn(case["raw"]) == case["expected"], case["raw"]


@needs_core
@pytest.mark.parametrize("section", SECTIONS)
def test_core_sections(section):
    for case in FIXTURE[section]:
        got = CORE[section](case)
        assert _same(got, _expected(section, case)), (section, case["name"], got)


@needs_core
def test_core_parse():
    for case in FIXTURE["parse"]:
        assert CORE["parse"](case["raw"]) == case["expected"], case["raw"]


def _core_json(name):
    return lambda *a: json.loads(getattr(totalreclaw_core, name)(*a))


@pytest.mark.parametrize("prompt, parse", [
    pytest.param(sfj._py_update_check_prompt, sfj._py_parse_update_check, id="python_fallback"),
    pytest.param(sfj.update_check_prompt, sfj.parse_update_check, id="public_wrapper"),
    pytest.param(_core_json("update_check_prompt"), _core_json("parse_update_check"), id="core",
                 marks=pytest.mark.skipif(not hasattr(totalreclaw_core, "update_check_prompt"),
                                          reason="installed totalreclaw_core predates the update check")),
])
def test_update_check(prompt, parse):
    for case in FIXTURE["update_check"]["prompt"]:
        assert prompt(case["existing"], case["candidate"]) == _expected("prompt", case), case["name"]
    for case in FIXTURE["update_check"]["parse"]:
        assert parse(case["raw"]) == case["expected"], case["raw"]


def test_eval_prompt_drift_python_port():
    ev = FIXTURE["eval_pair"]
    got = sfj._py_judge_prompt(ev["existing"], ev["candidate"])
    assert got == {"system": ev["system"], "user": ev["user"]}


@needs_core
def test_eval_prompt_drift_core():
    ev = FIXTURE["eval_pair"]
    got = json.loads(totalreclaw_core.judge_prompt(ev["existing"], ev["candidate"]))
    assert got == {"system": ev["system"], "user": ev["user"]}


# ---- parser edge cases and the resolve order, on the fallback ----

def test_parse_non_string_is_none():
    for v in (None, 3, [], {}, b"SAME"):
        assert sfj.parse_judge_answer(v) is None


def test_parse_unterminated_think_is_none():
    assert sfj._py_parse_judge_answer("<think>maybe SAME") is None
    assert sfj._py_parse_judge_answer("<think>a</think><think>b SAME") is None


def test_parse_lookalikes_are_none():
    for raw in ("SAMENESS", "UNRELATEDLY", "SUBSETS", "update_it", "unsame"):
        assert sfj._py_parse_judge_answer(raw) is None, raw
    assert sfj._py_parse_judge_answer("unrelated") == "UNRELATED"


def test_parse_exact_relation_key_wins():
    assert sfj._py_parse_judge_answer('{"RELATION": "UPDATE", "relation": "SAME"}') == "SAME"


def _plan(pairs, fallback_action="store"):
    return {"kind": "ask", "pairs": pairs, "fallback": {"action": fallback_action, "match": None}}


def _pair(fid, text, pending=False, sim=0.9):
    return {"fact_id": fid, "text": text, "pending": pending, "similarity": sim}


def test_resolve_order_skip_beats_none_beats_replace():
    plan = _plan([_pair("a", "x y z"), _pair("b", "p q r")])
    assert sfj._py_resolve_judged_write("new fact", plan, [None, "SAME"])["match"]["fact_id"] == "b"
    assert sfj._py_resolve_judged_write("new fact", plan, ["UPDATE", "SUBSET"])["action"] == "skip"
    d = sfj._py_resolve_judged_write("new fact", plan, ["UPDATE", None])
    assert (d["action"], d["judged"], d["relation"]) == ("store", False, None)


def test_resolve_superset_needs_strictly_more_tokens():
    plan = _plan([_pair("a", "golden retriever dog Biscuit")])
    assert sfj._py_resolve_judged_write("silver labrador dog Rex", plan, ["SUPERSET"])["action"] == "skip"
    d = sfj._py_resolve_judged_write("silver labrador dog Rex swimmer", plan, ["SUPERSET"])
    assert d["action"] == "supersede" and d["relation"] == "SUPERSET"


def test_resolve_pending_replace_and_bad_verdicts():
    plan = _plan([_pair("pending-0", "x y z", pending=True)], "skip")
    assert sfj._py_resolve_judged_write("new", plan, ["NEGATION"])["action"] == "replace_pending"
    with pytest.raises(ValueError):
        sfj._py_resolve_judged_write("new", plan, [])
    with pytest.raises(ValueError):
        sfj._py_resolve_judged_write("new", plan, ["MAYBE"])


def test_forget_resolve_order():
    plan = {"kind": "ask",
            "pairs": [{"id": "e1", "text": "t", "cosine": 0.9}, {"id": "e2", "text": "t", "cosine": 0.7}],
            "fallback": {"id": "fb", "reason": "subset", "cosine": 0.5},
            "unjudged": {"id": "uj", "reason": "exact", "cosine": 0.5}}
    r = sfj._py_resolve_forget_judge
    assert r(plan, [None, "NEGATION"]) == {"id": "e2", "reason": "judge", "cosine": 0.7}
    assert r(plan, ["RELATED", None])["id"] == "fb"
    assert r(plan, ["UPDATE", "UNRELATED"])["id"] == "uj"
    with pytest.raises(ValueError):
        r(plan, [None])


@needs_core
def test_core_rejects_bad_input():
    with pytest.raises(ValueError):
        totalreclaw_core.plan_judged_write("t", "nope", "[]")
    with pytest.raises(ValueError):
        totalreclaw_core.plan_judged_write("t", "[]", "{}")
    with pytest.raises(ValueError):
        totalreclaw_core.resolve_judged_write("t", "{}", "[]")
    with pytest.raises(ValueError):
        totalreclaw_core.plan_forget_judge("t", "[]", "{}")
    with pytest.raises(ValueError):
        totalreclaw_core.resolve_forget_judge("{}", "[]")


@pytest.mark.parametrize("plan", [{}, {"kind": "nope"}, {"kind": "ask"}, [], None])
def test_malformed_plan_raises_value_error_fallback(plan):
    with pytest.raises(ValueError):
        sfj._py_resolve_judged_write("t", plan, [])
    with pytest.raises(ValueError):
        sfj._py_resolve_forget_judge(plan, [])


def test_decided_write_plan_without_decision_raises_value_error():
    with pytest.raises(ValueError):
        sfj._py_resolve_judged_write("t", {"kind": "decided"}, [])


@needs_core
@pytest.mark.parametrize("plan", [{}, {"kind": "nope"}, {"kind": "ask"}])
def test_malformed_plan_raises_value_error_core_and_wrapper(plan):
    with pytest.raises(ValueError):
        totalreclaw_core.resolve_judged_write("t", json.dumps(plan), "[]")
    with pytest.raises(ValueError):
        totalreclaw_core.resolve_forget_judge(json.dumps(plan), "[]")
    with pytest.raises(ValueError):
        sfj.resolve_judged_write("t", plan, [])
    with pytest.raises(ValueError):
        sfj.resolve_forget_judge(plan, [])
