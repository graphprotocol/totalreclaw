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


@cases(SWEEP, "unchanged_clean_cases")
def test_clean_unchanged(case):
    out = json.loads(core.clean_summary(case["blob"], _dumps(case["entries"])))
    assert out == {"blob": case["blob"], "dropped": []}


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


@cases(SWEEP, "plan_output_cases")
def test_plan_output(case):
    plan = json.loads(
        core.plan_forget_sweep(
            _dumps(case["target"]), case["target_active"], _dumps(case["rows"])
        )
    )
    assert {r["id"]: json.loads(r["blob"]) for r in plan["rewrite"]} == case["rewrite_blobs"]
    assert {r["id"]: r["text"] for r in plan["remaining"]} == case["remaining_text"]


SECRET = "Zyxqvian"
#: A lone surrogate, as ``json.loads`` can return. PyO3's ``&str`` would raise
#: ``UnicodeEncodeError``, which carries the whole string.
BROKEN = f"User is {SECRET} \ud83d"
OK_ENTRIES = '[{"id":"t","text":"User is vegetarian"}]'
OK_TARGET = '{"id":"t","text":"User is vegetarian"}'
BAD_ENTRIES = f'[{{"id":"t","text":"x","embedding":"{SECRET}"}}]'

#: (name, call) pairs where a JSON or blob argument is broken or has a wrong type.
REFUSALS = [
    ("mentions.entries", lambda: core.mentions_forgotten("x", BROKEN)),
    ("note.entries", lambda: core.is_forgotten_note("x", BROKEN)),
    ("write.embedding", lambda: core.check_forgotten_write("x", BROKEN, "[]")),
    ("write.entries", lambda: core.check_forgotten_write("x", "null", BROKEN)),
    ("plan.target", lambda: core.plan_forget_sweep(BROKEN, True, "[]")),
    ("plan.rows", lambda: core.plan_forget_sweep(OK_TARGET, True, BROKEN)),
    ("row_kind.blob", lambda: core.row_kind(BROKEN)),
    ("row_hits.blob", lambda: core.row_hits(BROKEN, OK_ENTRIES)),
    ("row_hits.entries", lambda: core.row_hits("x", BROKEN)),
    ("rows_hits.rows", lambda: core.rows_hits(BROKEN, OK_ENTRIES)),
    ("rows_hits.entries", lambda: core.rows_hits("[]", BROKEN)),
    ("clean.blob", lambda: core.clean_summary(BROKEN, OK_ENTRIES)),
    ("clean.entries", lambda: core.clean_summary("x", BROKEN)),
    ("bad.mentions", lambda: core.mentions_forgotten("x", BAD_ENTRIES)),
    ("bad.note", lambda: core.is_forgotten_note("x", BAD_ENTRIES)),
    ("bad.write", lambda: core.check_forgotten_write("x", "null", BAD_ENTRIES)),
    ("bad.plan", lambda: core.plan_forget_sweep(OK_TARGET, True, f'"{SECRET}"')),
    ("bad.row_hits", lambda: core.row_hits("x", BAD_ENTRIES)),
    ("bad.rows_hits", lambda: core.rows_hits(f'"{SECRET}"', OK_ENTRIES)),
    ("bad.clean", lambda: core.clean_summary("x", BAD_ENTRIES)),
    ("match.embedding", lambda: core.match_forgotten("x", BROKEN, "[]")),
    ("match.entries", lambda: core.match_forgotten("x", "null", BROKEN)),
    ("release.embedding", lambda: core.forget_release_ids("x", BROKEN, "[]")),
    ("release.entries", lambda: core.forget_release_ids("x", "null", BROKEN)),
    ("bad.match.embedding", lambda: core.match_forgotten("x", f'"{SECRET}"', "[]")),
    ("bad.match.entries", lambda: core.match_forgotten("x", "null", BAD_ENTRIES)),
    ("bad.release.embedding", lambda: core.forget_release_ids("x", f'"{SECRET}"', "[]")),
    ("bad.release.entries", lambda: core.forget_release_ids("x", "null", BAD_ENTRIES)),
]


@pytest.mark.parametrize("call", [c for _, c in REFUSALS], ids=[n for n, _ in REFUSALS])
def test_errors_hold_no_memory_text(call):
    with pytest.raises(ValueError) as err:
        call()
    assert type(err.value) is ValueError
    assert SECRET not in f"{err.value!s} {err.value!r} {err.value.args!r}"


def test_plain_text_with_a_lone_surrogate_is_read_like_wasm():
    assert core.mentions_forgotten(BROKEN, OK_ENTRIES) == "null"
    assert core.is_forgotten_note(BROKEN, OK_ENTRIES) is False
    assert json.loads(core.split_units(BROKEN))[0].startswith(f"User is {SECRET}")
    assert core.check_forgotten_write(BROKEN, "null", OK_ENTRIES) == "null"
    assert core.match_forgotten(BROKEN, "null", OK_ENTRIES) == "null"
    assert core.forget_release_ids(BROKEN, "null", OK_ENTRIES) == "[]"
    assert core.is_forget_request(BROKEN) is False
    assert core.forget_user_note(False, "\ud83d") == "Nothing was removed."
