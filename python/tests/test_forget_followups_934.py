"""#934: the target is itself a write that waits or is under way, odd entries in
the forget list, and each memory listed once."""
import asyncio
import json
import uuid
from unittest.mock import patch

import pytest

import totalreclaw_core
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.forget_write import write_hit
from totalreclaw.userop import NothingSentError
from totalreclaw.write_gate import ledger_for

from .test_complete_forget_934 import PIZZA, SA, SCUBA, _forget, env  # noqa: F401

SUMMARY = {"text": "Trip was planned.", "type": "summary", "source": "derived", "schema_version": "1.0"}
CLAIM = {"text": SCUBA, "type": "claim", "source": "user", "schema_version": "1.0"}


def _pending(client, claim, sent):
    led, fact_id = ledger_for(client), str(uuid.uuid4())
    led.record_blob(fact_id, json.dumps({"id": fact_id, **claim}), pending=True)
    if sent:
        assert led.claim_send([fact_id])
    return fact_id


@pytest.mark.parametrize("digest", [False, True])
def test_a_second_forget_of_a_summary_under_way_does_not_say_not_found(env, digest):  # noqa: F811
    state, client, vault = env
    if digest:
        vault.add("digest", kind="summary", extra={"c": "dig"}, embedding=False)
    target = _pending(client, SUMMARY, True)
    first = _forget(state, target)
    assert first["deleted"] is False and first["reason"] == "write_unknown", first
    second = _forget(state, target)
    assert second.get("error") != "Memory not found", second


def test_a_second_forget_removes_a_summary_that_landed(env):  # noqa: F811
    state, client, vault = env
    target = _pending(client, SUMMARY, True)
    _forget(state, target)
    row = vault.crystal("Trip was planned.")
    vault.rows[target] = vault.rows.pop(row)
    _forget(state, target)
    assert not vault.rows[target]["active"]


def test_a_refused_batch_does_not_name_the_target_as_not_stored(env):  # noqa: F811
    state, client, vault = env
    vault.add(SCUBA + "!")
    target = _pending(client, CLAIM, False)

    async def refuse(**kw):
        raise NothingSentError("no")

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=refuse):
        out = _forget(state, target)
    assert SCUBA not in out.get("not_stored", []), out


def test_a_pinned_target_that_only_waits_is_asked_about(env):  # noqa: F811
    state, client, vault = env
    target = _pending(client, {**CLAIM, "pin_status": "pinned"}, False)
    out = run_sync(client.complete_forget(target))
    assert out.get("kept_pinned") and ledger_for(client).claim_send([target])
    assert not client.forget_ledger.entries()


def test_a_target_under_way_is_not_called_deleted_when_other_rows_go(env):  # noqa: F811
    state, client, vault = env
    copy = vault.add(SCUBA + "!")
    target = _pending(client, CLAIM, True)
    out = _forget(state, target)
    assert not vault.rows[copy]["active"]
    assert out["deleted"] is False and out["reason"] == "write_unknown", out


def test_after_a_cancel_the_removed_rows_are_not_sent_again(env):  # noqa: F811
    state, client, vault = env
    target = vault.add(SCUBA)

    async def cancelled(**kw):
        raise asyncio.CancelledError()

    with patch("totalreclaw.forget_op.build_and_send_userop_batch", new=cancelled):
        with pytest.raises(BaseException):
            _forget(state, target)
    assert not ledger_for(client).claim_send([target])


def test_an_id_with_two_contents_is_left_alone(env):  # noqa: F811
    state, client, vault = env
    bare = "00000000-0000-4000-8000-000000000001"  # listed before the long form
    vault.add(SCUBA, fact_id=bare)
    vault.add(PIZZA, fact_id=f"{SA.lower()}:{bare}")
    out = _forget(state, bare)
    assert out["deleted"] is False and out["reason"] == "unreadable", out
    assert not vault.sends and not client.forget_ledger.entries()
    copy = vault.add(SCUBA + "!")
    out = _forget(state, copy)
    assert out["complete"] is False and vault.rows[bare]["active"], out


def test_a_summary_target_with_leftovers_says_to_forget_them_by_id(env):  # noqa: F811
    state, client, vault = env
    target = vault.crystal("Trip was planned.")
    vault.add("digest", kind="summary", extra={"c": "dig"}, embedding=False)
    vault.send_errors = [NothingSentError("no"), NothingSentError("no")]
    out = _forget(state, target)
    assert out["remaining"] and "by its own id" in out["next_step"], out


def test_a_replacement_row_that_cannot_be_embedded_is_still_cleaned(env):  # noqa: F811
    state, client, vault = env
    target = vault.add(SCUBA)
    summary = vault.crystal(f"Trip budget was planned. {SCUBA}.")
    with patch("totalreclaw.embedding.get_embedding", side_effect=RuntimeError("no model")):
        out = _forget(state, target)
    assert [r["id"] for r in out["rewritten"]] == [summary] and not vault.rows[summary]["active"], out


def test_a_note_question_repeats_no_forgotten_text(env):  # noqa: F811
    from .test_forget_write_guards_934 import NOTE, _remember

    state, client, vault = env
    client.forget_ledger.record("s1", SCUBA)
    out = _remember(state, NOTE)
    assert out["confirmation_required"] == "restates_forgotten", out
    assert out["restates"] == [] and "restates_total" not in out, out
    assert "Name the texts" not in out["next_step"]


@pytest.mark.parametrize("where", ["target", "list"])
def test_half_an_emoji_does_not_stop_a_forget_or_the_check(env, where):  # noqa: F811
    state, client, vault = env
    cut = "User loves the beach \ud83c"
    if where == "list":
        client.forget_ledger.record("old", cut)
        client.forget_ledger._entries = None
    target = vault.add(cut if where == "target" else SCUBA)
    out = _forget(state, target)
    assert out["deleted"] is True, out
    if where == "list":
        assert write_hit(SCUBA, None, client.forget_ledger.entries())


@pytest.mark.parametrize("bad", [
    {"id": "b1"}, {"id": "b2", "text": None}, {"id": "b3", "text": 7},
    {"id": "b4", "text": "User likes rock", "embedding": "x"},
    {"id": "b5", "text": "User likes rock", "embedding": [1, "a"]},
    {"id": 6, "text": "User likes rock"},
])
def test_one_unreadable_entry_does_not_switch_the_check_off(env, bad):  # noqa: F811
    state, client, vault = env
    good = {"id": "g", "text": SCUBA, "at": 1}
    client.forget_ledger._file.save([{**bad, "at": 1}, good], keep_empty=True)
    assert write_hit(SCUBA, None, client.forget_ledger.entries())


def test_the_user_hears_how_many_old_entries_a_full_list_drops(env):  # noqa: F811
    state, client, vault = env
    client.forget_ledger._file.save(
        [{"id": f"i{n}", "text": f"User forgot item number {n}", "at": n + 1} for n in range(700)],
        keep_empty=True,
    )
    out = _forget(state, vault.add(SCUBA))
    assert "the 201 oldest" in out["next_step"], out["next_step"]
    assert len(client.forget_ledger.entries()) == 500


@pytest.mark.parametrize("cleaned", [True, False])
def test_a_summary_core_names_twice_is_listed_once(env, cleaned):  # noqa: F811
    """Core can name a summary in `rewrite` and in `remaining` (#1023)."""
    state, client, vault = env
    target = vault.add(SCUBA)
    summary = vault.crystal(f"Trip budget was planned. {SCUBA}.")
    real = totalreclaw_core.plan_forget_sweep

    def both(*a):
        plan = json.loads(real(*a))
        assert [i["id"] for i in plan["rewrite"]] == [summary]
        plan["remaining"].append({"id": summary, "text": "old", "kind": "summary", "pinned": False})
        return json.dumps(plan)

    send = vault.send_batch

    async def refuse(**kw):
        raise NothingSentError("no")

    with patch("totalreclaw.forget_op.plan_forget_sweep", new=both), patch(
        "totalreclaw.forget_op.build_and_send_userop_batch", new=send if cleaned else refuse
    ):
        out = _forget(state, target)
    ids = [r["id"] for r in out["remaining"]]
    assert len(ids) == len(set(ids)) == out["remaining_count"], out
    if cleaned:  # listed under the id and text it has now
        assert ids == [out["rewritten"][0]["new_id"]] and SCUBA not in out["remaining"][0]["text"], out
    else:
        assert summary in ids, out
