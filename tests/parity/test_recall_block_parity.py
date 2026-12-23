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
