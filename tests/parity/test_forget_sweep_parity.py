"""PyO3 leg of the complete-forget vectors (#934).

Reads the same two files as ``rust/totalreclaw-core/tests/forget_sweep_parity.rs``
and ``tests/parity/forget-sweep-parity.test.ts``. Needs a ``totalreclaw_core``
wheel built from this checkout.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import totalreclaw_core as core

FIXTURES = Path(__file__).resolve().parent / "fixtures"
GUARD = json.loads((FIXTURES / "forget-guard-v1.json").read_text("utf-8"))
SWEEP = json.loads((FIXTURES / "forget-sweep-v1.json").read_text("utf-8"))


def _dumps(value):
    return json.dumps(value, ensure_ascii=False)


def _ids(cases):
    return [str(c.get("name", i)) for i, c in enumerate(cases)]


def cases(fixture, key):
    return pytest.mark.parametrize("case", fixture[key], ids=_ids(fixture[key]))


@cases(GUARD, "mention_cases")
def test_mentions(case):
    out = core.mentions_forgotten(case["text"], _dumps(case["entries"]))
    assert json.loads(out) == case["expected"]


@cases(GUARD, "note_cases")
def test_notes(case):
    assert core.is_forgotten_note(case["text"], _dumps(case["entries"])) is case["expected"]


@cases(GUARD, "unit_cases")
def test_units(case):
    assert json.loads(core.split_units(case["text"])) == case["expected"]


@cases(GUARD, "write_cases")
def test_writes(case):
    out = core.check_forgotten_write(
        case["text"], _dumps(case["embedding"]), _dumps(case["entries"])
    )
    assert json.loads(out) == case["expected"]


@cases(SWEEP, "sweep_cases")
def test_sweep(case):
    plan = json.loads(
        core.plan_forget_sweep(
            _dumps(case["target"]), case["target_active"], _dumps(case["rows"])
        )
    )
    got = {
        "unreadable": plan["unreadable"],
        "weak_target": plan["weak_target"],
        "tombstone": plan["tombstone"],
        "rewrite": [{k: r[k] for k in ("id", "dropped")} for r in plan["rewrite"]],
        "emptied": plan["emptied"],
        "remaining": [{k: r[k] for k in ("id", "kind", "pinned")} for r in plan["remaining"]],
        "similar": [r["id"] for r in plan["similar"]],
    }
    assert got == case["expected"]


@cases(SWEEP, "clean_cases")
def test_clean(case):
    out = json.loads(core.clean_summary(case["blob"], _dumps(case["entries"])))
    if case["expected"] is None:
        assert out is None
    else:
        assert out["dropped"] == case["expected"]["dropped"]
        assert json.loads(out["blob"]) == case["expected"]["blob"]


def test_clean_keeps_unknown_keys_and_large_integers():
    blob = (
        '{"text":"We met. User is vegetarian.","future":[123456789012345678901234567890],'
        '"metadata":{"subtype":"session_crystal","n":18446744073709551617}}'
    )
    out = json.loads(
        core.clean_summary(blob, _dumps([{"id": "t", "text": "User is vegetarian"}]))
    )
    cleaned = json.loads(out["blob"])
    assert cleaned["future"] == [123456789012345678901234567890]
    assert cleaned["metadata"]["n"] == 18446744073709551617
    assert cleaned["text"] == "We met."


@cases(SWEEP, "row_kind_cases")
def test_row_kind(case):
    assert core.row_kind(case["blob"]) == case["expected"]


@cases(SWEEP, "row_hits_cases")
def test_row_hits(case):
    assert core.row_hits(case["blob"], _dumps(case["entries"])) is case["expected"]


@cases(SWEEP, "rows_hits_cases")
def test_rows_hits(case):
    out = core.rows_hits(_dumps(case["rows"]), _dumps(case["entries"]))
    assert json.loads(out) == case["expected"]


@cases(SWEEP, "user_note_cases")
def test_user_note(case):
    assert core.forget_user_note(case["deleted"], case["reason"]) == case["expected"]


@cases(SWEEP, "next_step_cases")
def test_next_step(case):
    got = core.forget_next_step(
        case["has_remaining"], case["has_similar"], case["is_summary"]
    )
    assert got == case["expected"]


def test_bad_json_raises_without_memory_text():
    with pytest.raises(ValueError) as err:
        core.check_forgotten_write("x", '"Zyxqvian"', "[]")
    assert "Zyxqvian" not in str(err.value)
