"""#934: a forget through the tool also cleans the local decision log (#1020),
and a save that is sent again is checked first."""
from __future__ import annotations

import json
from unittest.mock import patch

import pytest

import totalreclaw_core
from totalreclaw.crypto import encrypt
from totalreclaw.tuning_loop import decisions_log_path
from totalreclaw.write_gate import RecentWriteLedger

from .test_callers_maybe_stored_646_650 import SA, stack  # noqa: F401
from .test_complete_forget_934 import PIZZA, SCUBA, _forget, env  # noqa: F401
from .test_forget_resend_934 import FACT, lost_write, subgraph


def _log_row(client, text, existing="older", plain=False):
    claim = json.dumps({"id": existing, "text": text, "type": "claim", "source": "user", "schema_version": "1.0"})
    row = {"ts": 1, "existing_claim_id": existing, "new_claim_id": "n", "action": "supersede_existing"}
    if plain:
        row["loser_claim_json"] = claim
    else:
        row["loser_claim_enc"] = encrypt(claim, client._keys.encryption_key)
    path = decisions_log_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as fh:
        fh.write(json.dumps(row) + "\n")


def _rows():
    path = decisions_log_path()
    return [json.loads(x) for x in path.read_text().splitlines()] if path.exists() else []


@pytest.mark.parametrize("kind", ["id", "text", "plain"])
def test_the_forget_tool_removes_the_decision_log_rows(env, kind):  # noqa: F811
    state, client, vault = env
    target = vault.add(SCUBA)
    _log_row(client, SCUBA, existing=target if kind == "id" else "older", plain=kind == "plain")
    _log_row(client, PIZZA, existing="other")
    out = _forget(state, target)
    assert out["deleted"] is True, out
    assert [r["existing_claim_id"] for r in _rows()] == ["other"]


def test_a_replaced_memory_leaves_the_decision_log_too(env):  # noqa: F811
    state, client, vault = env
    old = vault.add(SCUBA)
    vault.rows[old]["active"] = False
    _log_row(client, SCUBA, existing=old)
    _log_row(client, SCUBA, existing="never-seen")
    assert _forget(state, old)["error"] == "Memory not found"
    assert [r["existing_claim_id"] for r in _rows()] == ["never-seen"]
    assert _forget(state, "never-seen")["error"] == "Memory not found"
    assert len(_rows()) == 1, "a missing memory may only not be indexed yet"


@pytest.mark.asyncio
async def test_an_old_unanswered_save_is_checked_too(stack, monkeypatch):  # noqa: F811
    w, client, _ = stack
    subgraph(client, monkeypatch, {"t": FACT})
    fid = await lost_write(w, client, 26 * 60, FACT)
    before = len(w.executed_payloads)
    await client.complete_forget("t")
    w.advance(120)
    assert not [p for p in w.executed_payloads[before:] if fid.encode() in p and len(p) > 400]


def test_a_save_is_checked_again_before_it_is_sent():
    led = RecentWriteLedger()
    led.record_blob("a", "{}", pending=True)
    real, seen = led._lock, []

    class Lock:
        def __enter__(self):
            return real.__enter__()

        def __exit__(self, *exc):
            result = real.__exit__(*exc)
            if not seen:
                seen.append(True)
                seen.append(led.block(["a"]))
            return result

    led._lock = Lock()
    assert led.claim_send(["a"]) is False and seen[1] == set()


def test_an_error_in_the_check_stops_a_second_send(env):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("s1", SCUBA)
    led = RecentWriteLedger()
    led.forget_list = client.forget_ledger
    led.record_blob("a", json.dumps({"id": "a", "text": PIZZA, "type": "claim"}), pending=True)
    assert led.claim_send(["a"])
    with patch.object(totalreclaw_core, "rows_hits", side_effect=RuntimeError("no")):
        assert led.claim_send(["a"]) is False
    assert led.claim_send(["a"])


@pytest.mark.parametrize("bad", [float("nan"), float("inf")])
def test_a_vector_that_is_not_a_number_does_not_stop_every_second_send(env, bad):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("s1", SCUBA)
    client.forget_ledger.record("s2", "User flies kites", [bad] * 640)
    led = RecentWriteLedger()
    led.forget_list = client.forget_ledger
    led.record_blob("a", json.dumps({"id": "a", "text": PIZZA, "type": "claim"}), pending=True)
    assert led.claim_send(["a"]) and led.claim_send(["a"])
