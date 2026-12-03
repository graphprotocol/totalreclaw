"""Sensitive-override notices (internal#848) and the forced-write log line (rc4 Finding #3)."""
from __future__ import annotations

import json
import logging
from unittest.mock import patch

import pytest

from totalreclaw import pii
from totalreclaw.pii import (
    CONFIRM_NEXT_STEP, SAME_TURN_NEXT_STEP, VALUE_MISMATCH_NEXT_STEP,
    block_notice, confirmations, note_turn_completed, screen_explicit,
)

A = "My IBAN is GB82 WEST 1234 5698 7654 32"
B = "My IBAN is DE89 3704 0044 0532 0130 00"


def _blocked(text, **kw):
    result, notice = screen_explicit(text, **kw)
    assert notice is not None
    return notice


def test_confirm_next_step_text():
    assert "show them the exact text you sent in this call" in CONFIRM_NEXT_STEP
    assert "Never store a paraphrase or a description of the value instead" in CONFIRM_NEXT_STEP
    assert "never tell the user it was stored while stored is false" in CONFIRM_NEXT_STEP


def test_first_block_has_no_confirm_rejected_and_keeps_key_order():
    notice = _blocked(A, allow_sensitive=False)
    assert notice["next_step"] == CONFIRM_NEXT_STEP
    assert "confirm_rejected" not in notice
    assert list(notice) == ["stored", "blocked", "category", "message", "override", "confirm_token", "next_step"]


def test_block_notice_without_token_is_unchanged():
    result = pii.check(A)
    assert list(block_notice(result)) == ["stored", "blocked", "category", "message", "override"]


def test_rc4_flow_value_mismatch_then_original_token_stores():
    first = _blocked(A, allow_sensitive=False)
    note_turn_completed()
    second = _blocked(B, allow_sensitive=True, confirm_token=first["confirm_token"])
    assert second["confirm_rejected"] == "value_mismatch"
    assert second["next_step"] == VALUE_MISMATCH_NEXT_STEP
    assert second["confirm_token"] != first["confirm_token"]
    assert list(second)[-1] == "confirm_rejected"
    # the earlier token is still valid for the earlier text, and single use
    result, notice = screen_explicit(A, allow_sensitive=True, confirm_token=first["confirm_token"])
    assert notice is None
    again = _blocked(A, allow_sensitive=True, confirm_token=first["confirm_token"])
    assert again["confirm_rejected"] == "unknown_token"
    assert again["next_step"] == CONFIRM_NEXT_STEP


def test_same_turn_notice():
    first = _blocked(A, allow_sensitive=False)
    notice = _blocked(A, allow_sensitive=True, confirm_token=first["confirm_token"])
    assert notice["confirm_rejected"] == "same_turn"
    assert notice["next_step"] == SAME_TURN_NEXT_STEP
    assert "do not call again in this turn" in notice["next_step"]


def test_other_reasons_keep_the_default_next_step():
    unknown = _blocked(A, allow_sensitive=True, confirm_token="deadbeef")
    assert unknown["confirm_rejected"] == "unknown_token" and unknown["next_step"] == CONFIRM_NEXT_STEP
    missing = _blocked(A, allow_sensitive=True)
    assert missing["confirm_rejected"] == "no_token" and missing["next_step"] == CONFIRM_NEXT_STEP


def test_message_text_is_unchanged_by_a_rejection():
    first = _blocked(A, allow_sensitive=False)
    note_turn_completed()
    second = _blocked(B, allow_sensitive=True, confirm_token=first["confirm_token"])
    assert second["message"] == pii.check(B).message


# ---------------------------------------------------------------------------
# Forced-write log line (rc4 report Finding #3)
# ---------------------------------------------------------------------------

from tests.test_write_gate import LaggyClient, _plugin_state, _remember, fake_embedding  # noqa: E402

PARA = "The user follows a vegetarian diet"


@pytest.fixture
def _embeddings():
    with patch("totalreclaw.embedding.get_embedding", side_effect=fake_embedding):
        yield


def test_forced_write_over_a_near_duplicate_logs_the_skip_not_the_gate(_embeddings, caplog):
    client = LaggyClient()
    client.seed("User is vegetarian")
    with caplog.at_level(logging.INFO):
        forced = _remember(_plugin_state(client), PARA, force=True)
    assert forced["stored"] is True
    text = caplog.text
    assert "totalreclaw_remember force=true: near-duplicate check skipped by the caller (kind=" in text
    assert "write gate: action=confirm" not in text
    assert "vegetarian" not in text


def test_non_forced_remember_still_logs_the_gate_line(_embeddings, caplog):
    client = LaggyClient()
    client.seed("User is vegetarian")
    with caplog.at_level(logging.INFO):
        out = _remember(_plugin_state(client), PARA)
    assert out["stored"] is False
    assert "write gate: action=confirm" in caplog.text
    assert "near-duplicate check skipped" not in caplog.text
