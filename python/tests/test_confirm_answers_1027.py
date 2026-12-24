"""#1027: several confirmations on one save end, and a removal that is given up
is told to the user. Also the checks of #979 that had no test."""
from __future__ import annotations

import itertools
from unittest.mock import AsyncMock, patch

import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.pii import note_turn_completed
from totalreclaw.write_gate import GateDecision, GateMatch

from .test_forget_sticks_605 import env, _extract_returning  # noqa: F401
from .test_forget_write_guards_934 import (  # noqa: F401
    OTHER, SCUBA, SECRET_FACT, _capture, _drain, _ledger_ids, _queued_on_chain,
    _remember, _stored, distinct_embeddings, fake_embedding, forgot,
)

PLAIN = "User likes jazz"


@pytest.fixture(autouse=True)
def _execute_on(monkeypatch):
    """The write mode is switched off in the package (#1068); test it anyway."""
    import totalreclaw.crystals.recrystallize as module

    monkeypatch.setattr(module, "_EXECUTE_ENABLED", True)


def _pinned_gate(match_id=lambda: "pin-1"):
    async def check(client_, text, emb, mode="explicit", exclude_ids=(), **kw):
        if mode == "exact_only":
            return GateDecision(action="store", match=None)
        return GateDecision(
            action="confirm", match=GateMatch(match_id(), "Pinned", "near_duplicate", 0.9, True))

    return patch("totalreclaw.write_gate.check_store", new=check)


@pytest.mark.parametrize(
    "pinned,sensitive,forgotten",
    [c for c in itertools.product(["", "remember", "replace", "both"], [False, True], [False, True])],
)
def test_every_combination_of_questions_ends(env, pinned, sensitive, forgotten):  # noqa: F811
    state, client, vault = env
    text = SECRET_FACT if sensitive else PLAIN
    if forgotten:
        client.forget_ledger.record("c1", text, fake_embedding(text))
    args = {"allow_sensitive": True} if sensitive else {}
    if pinned in ("replace", "both"):
        args["replaces"] = "f1"
        client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": True})
    gate = _pinned_gate() if pinned in ("remember", "both") else patch.dict({})
    expected = [q for q, on in (
        ("sensitive", sensitive),
        ("pinned_replace", pinned in ("replace", "both")),
        ("restates_forgotten", forgotten),
        ("pinned_remember", pinned in ("remember", "both")),
    ) if on]
    asked, token = [], None
    with gate:
        for _ in range(len(expected) + 1):
            out = _remember(state, text, args={**args, **({"confirm_token": token} if token else {})})
            token = out.get("confirm_token")
            if not token:
                break
            asked.append(out.get("confirmation_required") or out["blocked"])
            assert _stored(vault) == []
            if sensitive and asked[-1] != "sensitive":
                assert "allow_sensitive" in out["next_step"]
            note_turn_completed()
    assert asked == expected, out
    assert _stored(vault) == [text], out


@pytest.mark.parametrize("question", ["sensitive", "restates_forgotten", "pinned_replace"])
def test_one_message_of_the_user_answers_no_question_asked_after_it(env, monkeypatch, question):  # noqa: F811
    """Hermes can run ``pre_llm_call`` more than once for one message."""
    from totalreclaw import pii, pin_confirm
    from totalreclaw.hermes import hooks

    for store in (pii.confirmations, pin_confirm.confirmations):  # process-wide
        monkeypatch.setattr(store, "_said", {})
    monkeypatch.setattr(hooks, "recall_for_query", lambda *a, **k: "")
    state, client, vault = env
    text = SECRET_FACT if question == "sensitive" else PLAIN
    args = {"allow_sensitive": True} if question == "sensitive" else {}
    if question == "restates_forgotten":
        client.forget_ledger.record("c1", text, fake_embedding(text))
    if question == "pinned_replace":
        args["replaces"] = "f1"
        client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": True})

    def llm_call(at, **mark):
        hooks.pre_llm_call(state, session_id="chat", user_message="x", turn_id=f"turn-{len(calls)}",
                           conversation_history=[{"role": "user", "content": "x", "timestamp": at, **mark}])
        calls.append(at)

    calls: list = []
    llm_call(100.0)
    token = _remember(state, text, args=args, session_id="chat")["confirm_token"]
    for again in ({}, {"display_kind": "process_complete"}, "sub-agent"):
        if again == "sub-agent":  # its own message is not one of the user
            with patch("totalreclaw.hermes.chat_gate._is_sub_agent", return_value=True):
                llm_call(150.0)
        else:
            llm_call(100.0 + len(again), **again)
        out = _remember(state, text, args={**args, "confirm_token": token}, session_id="chat")
        assert (out.get("confirmation_required") or out["blocked"]) == question, out
        token = out.get("confirm_token") or token
    assert _stored(vault) == []
    llm_call(200.0)
    _remember(state, text, args={**args, "confirm_token": token}, session_id="chat")
    assert _stored(vault) == [text]


def _to_the_second_question(state, args, conversation=None):
    """Answer the sensitive question and return the token of the pinned one."""
    first = _remember(state, SECRET_FACT, args=args, session_id=conversation)
    note_turn_completed(conversation)
    second = _remember(
        state, SECRET_FACT, args={**args, "confirm_token": first["confirm_token"]},
        session_id=conversation,
    )
    assert second["confirmation_required"] == "pinned_remember", second
    note_turn_completed(conversation)
    return second["confirm_token"]


@pytest.mark.parametrize("change", ["text", "conversation", "pinned_fact", "time"])
def test_a_carried_yes_covers_only_what_its_question_named(env, change, monkeypatch):  # noqa: F811
    from totalreclaw import pii, pin_confirm

    state, client, vault = env
    args = {"allow_sensitive": True}
    pin = ["pin-1"]
    with _pinned_gate(lambda: pin[0]):
        token = _to_the_second_question(state, args, "a")
        text, conversation = SECRET_FACT, "a"
        expected = "sensitive"
        if change == "text":
            text = "User's other card is 5500 0000 0000 0004"
        elif change == "conversation":
            conversation = "b"
        elif change == "pinned_fact":
            pin[0], expected = "pin-2", "pinned_remember"
        else:
            for store in (pii.confirmations, pin_confirm.confirmations):
                real = store._clock
                monkeypatch.setattr(
                    store, "_clock", lambda real=real: real() + pii.CONFIRM_TOKEN_TTL_SECONDS + 1)
        out = _remember(state, text, args={**args, "confirm_token": token}, session_id=conversation)
    assert (out.get("confirmation_required") or out.get("blocked")) == expected, out
    assert _stored(vault) == []


def test_a_removal_that_is_given_up_is_told_once_at_the_next_turn(forgot, tmp_path):
    from totalreclaw.agent.pending_store import PendingStoreQueue
    from totalreclaw.hermes import hooks
    from totalreclaw.operations import ForgetResult

    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    for _ in range(4):
        _drain(client, state, queue)
    assert queue.take_given_up_notice() is None
    _drain(client, state, queue)
    assert queue.count() == 0 and queue.take(10) == []
    # Kept in the file: a new process still tells the user.
    client._pending_store = PendingStoreQueue(queue.path, bytes(range(32)))
    with patch.object(type(client), "pending_store", new=client._pending_store, create=True):
        first = hooks.pre_llm_call(state, is_first_turn=False, user_message="hi")
        second = hooks.pre_llm_call(state, is_first_turn=False, user_message="hi")
    assert "q1" in first["context"] and "still stored" in first["context"]
    assert "scuba" not in first["context"].lower()
    assert "still stored" not in str(second)


def test_a_notice_that_cannot_be_written_keeps_the_entry(forgot, tmp_path):
    from totalreclaw.operations import ForgetResult

    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    with patch.object(queue, "give_up", return_value=False):
        for _ in range(5):
            _drain(client, state, queue)
    assert queue.count() == 1


# Checks of #979 that had no test (its audit, L10).

def test_a_state_that_cannot_be_read_is_not_taken_as_removed(forgot, tmp_path):
    from totalreclaw.operations import ForgetResult

    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(side_effect=RuntimeError("relay down"))
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    _drain(client, state, queue)
    client.forget.assert_awaited_once()
    assert queue.count() == 1


def test_a_forgotten_reason_is_checked_again_before_the_send(env):  # noqa: F811
    from totalreclaw import write_gate

    state, client, vault = env
    real = write_gate.check_store

    async def forget_meanwhile(*a, **kw):
        client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        return await real(*a, **kw)

    with patch.object(write_gate, "check_store", new=forget_meanwhile):
        out = _remember(state, OTHER, args={"reasoning": SCUBA})
    assert out["stored"] is False and _stored(vault) == [], out


def test_an_entity_is_dropped_for_its_role_or_when_its_check_fails(forgot):
    from totalreclaw import forget_write
    from totalreclaw.agent.extraction import ExtractedEntity

    client, state, vault = forgot
    entries = forget_write.ledger_entries(client)
    dog = ExtractedEntity(name="dog", type="concept")
    fact = {"text": OTHER, "entities": [ExtractedEntity(name="pet", type="concept", role=SCUBA), dog]}
    assert forget_write.drop_forgotten_entities(fact, entries)["entities"] == [dog]
    with patch.object(forget_write, "clean_summary", side_effect=RuntimeError("x")):
        assert forget_write.drop_forgotten_entities(fact, entries)["entities"] is None


def test_a_late_drop_in_an_earlier_group_keeps_the_messages_unread(env):  # noqa: F811
    from totalreclaw.agent import lifecycle

    state, client, vault = env
    state.add_message("user", "diving and jazz")
    state.add_message("assistant", "Nice.")
    real = lifecycle.decide_write

    def forget_meanwhile(text, *a, **kw):
        if text == OTHER:
            client.forget_ledger.record("s1", SCUBA, fake_embedding(SCUBA))
        return real(text, *a, **kw)

    with _extract_returning([(SCUBA, "claim"), (OTHER, "claim")]), \
            patch.object(lifecycle, "_LIFECYCLE_MAX_BATCH", 1), \
            patch.object(lifecycle, "decide_write", new=forget_meanwhile):
        lifecycle.auto_extract(state, mode="turn")
    assert _stored(vault) == [OTHER] and state.has_unprocessed_messages()


def test_a_stopped_run_counts_the_facts_already_written(monkeypatch, tmp_path):
    import totalreclaw.recrystallize as rec

    from totalreclaw import confirm_indexed as ci
    from .test_recrystallize import _FakeClient, _sample_plan

    # ``confirm_indexed`` is already replaced by the ``env`` fixture (autouse here):
    # replacing it again would leave that stand-in in place after the test.
    monkeypatch.setattr(ci, "confirm_indexed_many", AsyncMock(return_value=True))

    monkeypatch.setattr(rec, "RECRYSTALLIZE_STATE_DIR", tmp_path)
    real = rec._rewrite_session_facts

    async def stops_late(client, session, written, save):
        if len(session.facts) < 2:
            return await real(client, session, written, save)
        written["a1"] = "n1"
        raise rec._ForgottenInSession([("a2", "restates")])

    monkeypatch.setattr(rec, "_rewrite_session_facts", stops_late)
    lines: list = []
    run_sync(rec.execute_recrystallize(
        client=_FakeClient(), plan=_sample_plan(), write_side_fix_confirmed=True,
        confirm=True, progress=lines.append))
    assert "1 other fact(s) of it were already written" in "\n".join(lines)
