"""A forget removes the memory's rows from the local decision log (#1020)."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.client import TotalReclaw
from totalreclaw.crypto import decrypt
from totalreclaw.operations import ForgetResult
from totalreclaw.tuning_loop import decisions_log_path, remove_decision_rows

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/decision-log-v1.json").read_text()
)
KEY = bytes.fromhex(FIXTURE["key_hex"])
OWNER = FIXTURE["owner"]
LINES = FIXTURE["lines"]


@pytest.fixture(autouse=True)
def state_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    return tmp_path


def _write(*names: str) -> None:
    decisions_log_path().write_text("".join(LINES[n] + "\n" for n in names), encoding="utf-8")


def _left() -> list:
    by_line = {line: name for name, line in LINES.items()}
    return [by_line[line] for line in decisions_log_path().read_text(encoding="utf-8").splitlines()]


def test_reads_the_shared_vector():
    assert decrypt(FIXTURE["loser_claim_enc"], KEY) == FIXTURE["claim_json"]


@pytest.mark.parametrize("case", FIXTURE["forget_cases"], ids=lambda c: c["name"])
def test_forget_cases(case):
    _write(*LINES)

    unopened = remove_decision_rows(case["ids"], OWNER, case["text"], lambda enc: decrypt(enc, KEY))

    assert _left() == case["kept"]
    assert unopened == case["unopened"]
    assert stat.S_IMODE(os.stat(decisions_log_path()).st_mode) == 0o600
    assert os.listdir(decisions_log_path().parent) == ["decisions.jsonl"]


def test_no_match_and_no_file_change_nothing():
    remove_decision_rows(["gone"], OWNER)
    assert not decisions_log_path().exists()

    _write("winner_is_l")
    before = os.stat(decisions_log_path()).st_ino
    remove_decision_rows(["gone"], OWNER)
    assert os.stat(decisions_log_path()).st_ino == before


def test_a_bad_byte_does_not_stop_the_removal():
    decisions_log_path().write_bytes(
        b'{"existing_claim_id":"keep","note":"\xff"}\n' + LINES["loser_is_l"].encode() + b"\n"
    )

    remove_decision_rows(["l"], OWNER)

    assert decisions_log_path().read_bytes() == b'{"existing_claim_id":"keep","note":"\xff"}\n'


def test_a_link_is_kept_and_its_target_rewritten(state_dir):
    target = state_dir / "elsewhere.jsonl"
    target.write_text(LINES["loser_is_l"] + "\n" + LINES["winner_is_l"] + "\n")
    decisions_log_path().symlink_to(target)

    remove_decision_rows(["l"], OWNER)

    assert decisions_log_path().is_symlink()
    assert target.read_text() == LINES["winner_is_l"] + "\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "asked,success,left",
    [
        # The replaced memory, brought back under a new id (here "l"), is
        # forgotten: the old row goes by its text.
        (True, True, ["winner_is_l"]),
        (True, False, ["loser_is_l", "same_text_other_id", "winner_is_l"]),
        (False, True, ["loser_is_l", "same_text_other_id", "winner_is_l"]),
    ],
)
async def test_client_forget(asked, success, left):
    _write("loser_is_l", "same_text_other_id", "winner_is_l")
    client = TotalReclaw.__new__(TotalReclaw)
    client._wallet_address = OWNER
    client._relay = client._signing_priv_key = client._eoa_address = client._data_edge_address = None
    client._keys = MagicMock(encryption_key=KEY)
    client._ensure_address = client._ensure_registered = AsyncMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    snapshot = {"id": "l", "text": "I use Neovim as my editor", "embedding": None, "pinned": False}
    with patch("totalreclaw.client._fact_ids.own_payload_id", return_value="l"), patch(
        "totalreclaw.client.fetch_fact_plaintext", AsyncMock(return_value=snapshot)
    ), patch(
        "totalreclaw.client.forget_fact", AsyncMock(return_value=ForgetResult(success=success, fact_id="l"))
    ), patch("totalreclaw.client.ledger_for"), patch("totalreclaw.client.view_cache_for"), patch.object(
        TotalReclaw, "forget_ledger"
    ):
        await client.forget("l", suppress_reextraction=asked)

    assert _left() == left
