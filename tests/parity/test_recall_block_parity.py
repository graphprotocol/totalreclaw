"""PyO3 leg of the recalled-memories-as-data vectors (#924).

Reads the same file as ``rust/totalreclaw-core/src/recall_context.rs`` and
``recall-block-parity.test.ts``. Needs a core wheel built from this source.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import totalreclaw_core as core

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "recall-block-v1.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", FIXTURE["neutralize_cases"], ids=lambda c: c["name"])
def test_neutralize(case):
    assert core.neutralize_recall_tags(case["input"]) == case["expected"]


@pytest.mark.parametrize("case", FIXTURE["block_cases"], ids=lambda c: c["name"])
def test_block(case):
    items = json.dumps(case["items"])
    assert core.wrap_recall_context(items, case["now_unix"]) == case["wrapped"]
    assert core.format_recall_block(items, case["now_unix"]) == case["block"]


@pytest.mark.parametrize("case", FIXTURE["bad_item_cases"], ids=lambda c: c["name"])
def test_a_bad_item_is_left_out_alone(case):
    assert core.wrap_recall_context(case["items_json"], case["now_unix"]) == case["wrapped"]


def test_text_that_is_not_valid_unicode():
    """Never an error that quotes the input."""
    assert core.neutralize_recall_tags("a \ud800 b").startswith("a ")
    items = '[{"text":"SECRET \ud800"}]'  # the character itself, not an escape
    for fn in (core.wrap_recall_context, core.format_recall_block, core.format_recall_context):
        with pytest.raises(ValueError) as err:
            fn(items, 0)
        assert str(err.value) == "invalid input: not valid Unicode"
        assert not isinstance(err.value, UnicodeError)


@pytest.mark.parametrize("case", FIXTURE["block_cases"], ids=lambda c: c["name"])
def test_block_from_json_that_keeps_its_characters(case):
    items = json.dumps(case["items"], ensure_ascii=False)
    assert core.wrap_recall_context(items, case["now_unix"]) == case["wrapped"]

