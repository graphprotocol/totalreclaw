"""#1027: a yes counts for 30 minutes from when it was given and ends with the
save that used it; no "already pending" answer for sensitive text; a notice
leaves the queue only after it was told."""
from __future__ import annotations

from unittest.mock import AsyncMock, patch

from totalreclaw import pii
from totalreclaw.agent import pending_store
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.operations import ForgetResult
from totalreclaw.write_gate import GateDecision, GateMatch

from .test_confirm_followups_1027 import ARGS, _ask
from .test_forget_sticks_605 import env  # noqa: F401
from .test_forget_write_guards_934 import (  # noqa: F401
    SECRET_FACT, _drain, _queued_on_chain, _stored, distinct_embeddings, forgot,
)


async def _similar(client_, text, emb, mode="explicit", exclude_ids=(), **kw):
    if mode == "exact_only":
        return GateDecision(action="store", match=None)
    return GateDecision(
        action="confirm", match=GateMatch("m1", "Other", "near_duplicate", 0.9, False))


def _later(monkeypatch, seconds):
    for store in [pii.confirmations, *pii._extra_stores]:
        real = store._clock
        monkeypatch.setattr(store, "_clock", lambda real=real: real() + seconds)


def test_new_tokens_do_not_make_a_yes_last_longer(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    _, first = _ask(state, None)
    with patch("totalreclaw.write_gate.check_store", new=_similar):
        _, out = _ask(state, first["confirm_token"])
        assert out.get("possible_duplicate"), out
        _later(monkeypatch, pii.CONFIRM_TOKEN_TTL_SECONDS - 120)
        _, out = _ask(state, out["confirm_token"])
        assert out.get("possible_duplicate"), out
        _later(monkeypatch, 180)  # past 30 minutes since the yes
        question, out = _ask(state, out["confirm_token"])
    assert question == "sensitive" and _stored(vault) == [], out


def test_a_save_ends_the_tokens_that_carried_its_yes(env):  # noqa: F811
    state, client, vault = env
    _, first = _ask(state, None)
    with patch("totalreclaw.write_gate.check_store", new=_similar):
        _, kept = _ask(state, first["confirm_token"])
        _, kept_again = _ask(state, kept["confirm_token"])
        _, done = _ask(state, kept_again["confirm_token"], args={**ARGS, "force": True})
    assert done["stored"] is True, done
    for token in (kept["confirm_token"], kept_again["confirm_token"]):
        question, out = _ask(state, token, args={**ARGS, "force": True})
        assert question == "sensitive" and _stored(vault) == [SECRET_FACT], out


def test_sensitive_text_is_never_left_to_auto_extraction(env, monkeypatch):  # noqa: F811
    state, client, vault = env
    monkeypatch.setattr(state, "manual_remember_is_dup_of_pending", lambda t: True)
    _, first = _ask(state, None)
    _, out = _ask(state, first["confirm_token"])
    assert out["stored"] is True and _stored(vault) == [SECRET_FACT], out


def test_a_note_leaves_the_queue_only_after_it_was_told(forgot, tmp_path):  # noqa: F811
    client, state, vault = forgot
    queue = _queued_on_chain(client, vault, tmp_path)
    client.fact_removed = AsyncMock(return_value=False)
    client.forget = AsyncMock(return_value=ForgetResult(success=False, fact_id="q1"))
    for _ in range(5):
        _drain(client, state, queue)
    assert "q1" in queue.take_given_up_notice()
    assert queue._load(), "the note stays until the next take"
    pending_store._TOLD.clear()  # Hermes stops and starts again
    assert "q1" in queue.take_given_up_notice()
    assert queue.take_given_up_notice() is None and queue._load() == []
