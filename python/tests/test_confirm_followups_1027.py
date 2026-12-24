"""#1027 follow-ups: each yes stays with its own question, a result that stores
nothing keeps the answers given, and the notices at the next turn."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.hermes import hooks
from totalreclaw.operations import ForgetResult
from totalreclaw.pii import note_turn_completed
from totalreclaw.write_gate import GateDecision, GateMatch

from .test_confirm_answers_1027 import _pinned_gate
from .test_forget_sticks_605 import env  # noqa: F401
from .test_forget_write_guards_934 import (  # noqa: F401
    SCUBA, SECRET_FACT, _drain, _queued_on_chain, _remember, _stored,
    distinct_embeddings, fake_embedding, forgot,
)

ARGS = {"allow_sensitive": True}


def _ask(state, token, args=ARGS, text=SECRET_FACT):
    """One call, after a completed turn: ``(question asked or None, result)``."""
    note_turn_completed()
    out = _remember(state, text, args={**args, **({"confirm_token": token} if token else {})})
    return out.get("confirmation_required") or out.get("blocked"), out


@pytest.mark.parametrize("last", ["pinned_remember", "restates_forgotten"])
def test_the_yes_to_a_later_question_covers_only_what_it_named(env, last):  # noqa: F811
    state, client, vault = env
    client.forget_ledger.record("c1", SECRET_FACT, fake_embedding(SECRET_FACT))
    pin = ["pin-1"]
    if last == "pinned_remember":
        with _pinned_gate(lambda: pin[0]):
            token, asked = None, []
            for _ in range(3):
                question, out = _ask(state, token)
                token = out.get("confirm_token")
                asked.append(question)
            assert asked == ["sensitive", "restates_forgotten", "pinned_remember"], out
            pin[0] = "pin-2"
            question, out = _ask(state, token)
    else:
        # The forget list names another entry at the next call.
        _, first = _ask(state, None)
        _, second = _ask(state, first["confirm_token"])
        assert second["confirmation_required"] == last, second
        client.forget_ledger.release_ids(["c1"])
        client.forget_ledger.record("c2", SECRET_FACT, fake_embedding(SECRET_FACT))
        question, out = _ask(state, second["confirm_token"])
    assert question == last and _stored(vault) == [], out


def test_a_replay_of_the_last_token_asks_from_the_start(env):  # noqa: F811
    state, client, vault = env
    with _pinned_gate():
        _, first = _ask(state, None)
        _, second = _ask(state, first["confirm_token"])
        _, done = _ask(state, second["confirm_token"])
        assert done["stored"] is True, done
        question, out = _ask(state, second["confirm_token"])
    assert question == "sensitive" and _stored(vault) == [SECRET_FACT], out


def test_a_yes_to_the_request_question_answers_no_other(env):  # noqa: F811
    from totalreclaw.forgotten_confirm import CATEGORY, REQUEST_CATEGORY
    from totalreclaw.pii import Answers, confirmations

    token = confirmations.issue(REQUEST_CATEGORY, "a\x001\x00f1")
    note_turn_completed()
    assert Answers(token).redeem(confirmations, CATEGORY, "a\x001\x00f1") == "category_mismatch"


def test_a_result_that_stores_nothing_keeps_the_yes(env):  # noqa: F811
    state, client, vault = env
    # Sensitive text is never "already pending": that case needs another yes.
    text, args = SECRET_FACT, ARGS
    _, first = _ask(state, None, args, text)

    async def similar(client_, text, emb, mode="explicit", exclude_ids=(), **kw):
        if mode == "exact_only":
            return GateDecision(action="store", match=None)
        return GateDecision(
            action="confirm", match=GateMatch("m1", "Other", "near_duplicate", 0.9, False))

    with patch("totalreclaw.write_gate.check_store", new=similar):
        _, second = _ask(state, first["confirm_token"], args, text)
        assert second.get("possible_duplicate"), second
        assert ("allow_sensitive" in second["reason"]) is bool(args) and _stored(vault) == []
        question, out = _ask(state, second["confirm_token"], {**args, "force": True}, text)
    assert question is None and out["stored"] is True, out


def test_an_ordinary_duplicate_result_has_no_token(env):  # noqa: F811
    state, client, vault = env
    state._extraction_works = True
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
            patch.object(client, "recall", new=AsyncMock(return_value=[])):  # no pin
        out = _remember(state, "User likes jazz")
    assert out["suppressed"] and "confirm_token" not in out, out


def test_one_notice_that_fails_does_not_lose_the_other(forgot, tmp_path):  # noqa: F811
    client, state, vault = forgot
    queue = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    queue.take_unsaved_notice = lambda: "UNSAVED"

    def boom():
        raise TypeError("x")

    queue.take_given_up_notice = boom
    with patch.object(type(client), "pending_store", new=queue, create=True):
        out = hooks.pre_llm_call(state, is_first_turn=False, user_message="hi")
    assert "UNSAVED" in out["context"]


def test_no_queue_file_means_no_lock(tmp_path):
    queue = PendingStoreQueue(tmp_path / "q.sealed", bytes(range(32)))
    with patch.object(queue._file, "lock", side_effect=AssertionError("locked")):
        assert queue.take_given_up_notice() is None


def test_a_note_is_still_told_when_the_file_is_there(forgot, tmp_path):  # noqa: F811
    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    for _ in range(5):
        _drain(client, state, queue)
    assert "q1" in queue.take_given_up_notice()
    assert queue.take_given_up_notice() is None and SCUBA not in str(queue._load())


def test_a_yes_to_the_request_question_is_never_left_to_auto_extraction(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    monkeypatch.setattr(state, "manual_remember_is_dup_of_pending", lambda t: True)
    state._extraction_works = True
    monkeypatch.setattr(
        "totalreclaw.forget_write.core_check", lambda *a: {"decision": "request", "id": "f1"})
    _, first = _ask(state, None, {}, SCUBA)
    _, second = _ask(state, first["confirm_token"], {}, SCUBA)
    assert not second.get("suppressed"), second


def test_a_note_told_while_waiting_for_the_lock_is_not_told_again(forgot, tmp_path):  # noqa: F811
    from contextlib import contextmanager

    from totalreclaw.agent import pending_store

    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    for _ in range(5):
        _drain(client, state, queue)
    real = queue._file.lock
    notes = {pending_store._note_key(e) for e in queue._load() if pending_store._given_up(e)}
    assert notes

    @contextmanager
    def told_by_another_turn():
        with real():
            pending_store._TOLD[str(queue.path)] = notes
            yield

    queue._file.lock = told_by_another_turn
    assert queue.take_given_up_notice() is None


@pytest.mark.parametrize("pins, left_to_extraction", [
    ([], True),
    ([True], False),     # a pinned memory is near: the automatic path could drop the save
    (None, False),       # the pins cannot be read
])
def test_a_save_near_a_pinned_memory_is_not_left_to_extraction(env, pins, left_to_extraction):  # noqa: F811
    state, client, vault = env
    state._extraction_works = True
    found = None if pins is None else [MagicMock(pinned=p, embedding=None) for p in pins]
    read = AsyncMock(side_effect=OSError("down")) if pins is None else AsyncMock(return_value=found)
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
            patch.object(client, "recall", new=read, create=True):
        out = _remember(state, "User likes jazz")
    assert bool(out.get("suppressed")) is left_to_extraction, out


@pytest.mark.parametrize("cosine, left_to_extraction", [
    (0.25, True),    # a pinned memory about something else
    (0.35, False),
])
def test_how_near_a_pinned_memory_must_be(env, monkeypatch, cosine, left_to_extraction):  # noqa: F811
    from totalreclaw.hermes import tools

    state, client, vault = env
    state._extraction_works = True
    monkeypatch.setattr(tools, "_embed_for_remember", lambda t: [1.0, 0.0])
    pin = MagicMock(pinned=True, embedding=[cosine, (1 - cosine ** 2) ** 0.5])
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
            patch.object(client, "recall", new=AsyncMock(return_value=[pin])):
        out = _remember(state, "User likes jazz")
    assert bool(out.get("suppressed")) is left_to_extraction, out


def test_during_a_read_pause_a_save_stays_left_to_extraction(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    state._extraction_works = True
    monkeypatch.setattr("totalreclaw.agent.lifecycle._real_read_block", lambda c: object())
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
            patch.object(client, "recall", new=AsyncMock(side_effect=OSError("paused"))):
        out = _remember(state, "User likes jazz")
    assert out.get("suppressed"), out


def test_the_mirror_path_computes_one_vector(env, monkeypatch):  # noqa: F811
    from totalreclaw.hermes import tools

    from .test_forget_sticks_605 import fake_embedding

    state, client, vault = env
    state._extraction_works = True
    calls: list = []
    monkeypatch.setattr(tools, "_embed_for_remember", lambda t: calls.append(t) or fake_embedding(t))
    pin = MagicMock(pinned=True, embedding=None, id="p", text="other")
    with patch.object(state, "manual_remember_is_dup_of_pending", return_value=True), \
            patch.object(client, "recall", new=AsyncMock(return_value=[pin])):
        run_sync(tools.remember({"text": "User likes jazz"}, state, _from_mirror=True))
    assert calls == ["User likes jazz"]


@pytest.mark.parametrize("works, pins, mirror, marked", [
    (True, [], False, True),
    (True, [True], False, False),   # a pinned memory is near: stored at once
    (False, [], False, False),      # no working model: stored at once
    (True, [], True, False),        # a copy of a Hermes note: nobody asked
])
def test_a_message_is_marked_only_when_a_save_waits_for_it(env, works, pins, mirror, marked):  # noqa: F811
    state, client, vault = env
    state._extraction_works = works
    message = "remember that I like jazz records"
    state.add_message("user", message)
    state.track_pending_extract(message)
    found = [MagicMock(pinned=p, embedding=None) for p in pins]
    with patch.object(client, "recall", new=AsyncMock(return_value=found)):
        _remember(state, "I like jazz records", **({"_from_mirror": True} if mirror else {}))
    assert state.holds_explicit_save(message) is marked
