"""A forget removes the memory's rows from the local decision log (#1020)."""
from __future__ import annotations

import json
import os
import stat
from unittest.mock import AsyncMock, MagicMock

import pytest

from totalreclaw.hermes import tools
from totalreclaw.operations import ForgetResult
from totalreclaw.tuning_loop import decisions_log_path, remove_decision_rows

OWNER = "0x1234567890abcdef1234567890abcdef12345678"
FID = "0b8c7a3e-1111-4222-8333-444455556666"


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    return tmp_path


def _row(loser: str, winner: str) -> str:
    return json.dumps({"action": "supersede_existing", "existing_claim_id": loser, "new_claim_id": winner}) + "\n"


def _losers() -> list:
    return [json.loads(line)["existing_claim_id"] for line in decisions_log_path().read_text().splitlines()]


def test_removes_loser_and_winner_rows_in_either_id_form():
    decisions_log_path().write_text(
        _row(FID, "x") + _row("y", FID) + _row(f"{OWNER}:{FID}", "z") + _row("keep", "also")
    )

    remove_decision_rows([FID], OWNER)

    assert _losers() == ["keep"]
    assert stat.S_IMODE(os.stat(decisions_log_path()).st_mode) == 0o600
    assert os.listdir(decisions_log_path().parent) == ["decisions.jsonl"]


def test_no_match_and_no_file_change_nothing():
    remove_decision_rows([FID], OWNER)
    assert not decisions_log_path().exists()

    decisions_log_path().write_text(_row("a", "b"))
    before = os.stat(decisions_log_path()).st_ino
    remove_decision_rows([FID], OWNER)
    assert os.stat(decisions_log_path()).st_ino == before


def _state(success: bool):
    client = MagicMock()
    client.get_fact_pin_status = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=success, fact_id=FID, pinned=False))
    client._wallet_address = OWNER
    state = MagicMock()
    state.get_client.return_value = client
    return state


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "success,mirror,left",
    [(True, False, ["keep"]), (False, False, [FID, "keep"]), (True, True, [FID, "keep"])],
)
async def test_forget_tool(success, mirror, left):
    decisions_log_path().write_text(_row(FID, "x") + _row("keep", "also"))

    await tools.forget({"fact_id": FID}, _state(success), **({"_from_mirror": True} if mirror else {}))

    assert _losers() == left
