"""PyO3 leg of the conversation-date-note vectors.

Reads the same file as ``rust/totalreclaw-core/src/prompts.rs`` and
``conversation-date-note-parity.test.ts``. Needs a core wheel built from this
source.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
import totalreclaw_core as core

FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "conversation-date-note-v1.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: repr(c["date"]))
def test_note(case):
    assert core.conversation_date_note(case["date"]) == case["note"]
