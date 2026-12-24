"""When a forget removes the decision-log rows and when they stay (#986)."""
import json
import pytest
from unittest.mock import AsyncMock, patch
from totalreclaw import forget_op
from totalreclaw.userop import UserOpAmbiguousError
from totalreclaw.tuning_loop import decisions_log_path
from .test_complete_forget_934 import PIZZA, SCUBA, _forget, _refusal, env  # noqa: F401
from .test_forget_followups_934_log import _log_row, _rows


def left():
    return [r["existing_claim_id"] for r in _rows()]


def test_refused_forget_keeps_the_rows(env):
    state, client, vault = env
    t = vault.add(SCUBA)
    _log_row(client, SCUBA, existing=t)
    vault.send_errors = [_refusal("no")] * 5
    out = _forget(state, t)
    assert vault.sends and not out["deleted"] and left() == [t], out


def test_open_forget_removes_the_rows(env):
    state, client, vault = env
    t = vault.add(SCUBA)
    _log_row(client, SCUBA, existing=t)
    vault.send_errors = [UserOpAmbiguousError("maybe")] * 5
    out = _forget(state, t)
    assert vault.sends and out.get("complete") is not True and left() == [], out


def test_pinned_without_a_yes_keeps_the_rows(env):
    state, client, vault = env
    t = vault.add(SCUBA, pinned=True)
    _log_row(client, SCUBA, existing=t)
    _forget(state, t)
    assert left() == [t]


def test_a_copy_that_is_swept(env):
    state, client, vault = env
    t, c = vault.add(SCUBA), vault.add(SCUBA)
    _log_row(client, "an older wording", existing=c)
    _log_row(client, PIZZA, existing="other")
    assert _forget(state, t)["complete"] and left() == ["other"]


def test_state_read_fails_keeps(env):
    state, client, vault = env
    old = vault.add(SCUBA); vault.rows[old]["active"] = False
    _log_row(client, SCUBA, existing=old)
    with patch.object(forget_op, "_states_by_id", AsyncMock(side_effect=RuntimeError("x"))):
        out = _forget(state, old)
    assert out["error"] == "Memory not found" and left() == [old]


def test_foreign_id_touches_nothing(env):
    state, client, vault = env
    f = "0x" + "9" * 40 + ":abc"
    _log_row(client, SCUBA, existing=f); _log_row(client, SCUBA, existing="abc")
    _forget(state, f)
    assert len(left()) == 2


def test_a_broken_log_does_not_break_the_forget(env):
    state, client, vault = env
    t = vault.add(SCUBA)
    p = decisions_log_path(); p.parent.mkdir(parents=True, exist_ok=True); p.mkdir()
    assert _forget(state, t)["deleted"] is True


def test_a_row_that_cannot_be_opened_stays_and_no_text_is_logged(env, caplog):
    state, client, vault = env
    t = vault.add(SCUBA)
    p = decisions_log_path(); p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps({"existing_claim_id": "z", "loser_claim_enc": "AAAA"}) + "\n")
    assert _forget(state, t)["deleted"] is True and left() == ["z"]
    assert "could not be opened" in caplog.text and "scuba" not in caplog.text
