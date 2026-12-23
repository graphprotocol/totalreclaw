"""#1063: queued conversations wait while the model cannot be used; an outage is
not a try; an explicit remember is stored when extraction does not work."""
from __future__ import annotations

import json
import logging
from unittest.mock import AsyncMock, patch

import pytest

from totalreclaw.agent import pending_drain
from totalreclaw.hermes import drain_worker, hooks

from .test_defer_extraction_reads_paused import ASSIST4, USER4, _Env, _fact

from tests.conftest import QUEUE_VAULT, queue_file  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")

NO_MODEL = ["unavailable", "error", "empty"]


class _ModelEnv(_Env):
    answer = "ok"

    async def fake_llm(self, messages, mode="turn", existing_memories=None,
                       llm_config=None, dedup_context=None, outcome=None, said_at=None):
        self.llm_calls.append({"messages": list(messages)})
        outcome["llm"] = self.answer
        return list(self.llm_facts) if self.answer == "ok" else []


@pytest.fixture
def env(tmp_path, monkeypatch):
    path = tmp_path / ".pending_extract.jsonl"
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: path)
    monkeypatch.setattr(drain_worker, "_told_waiting", set())
    e = _ModelEnv()
    e.path = path

    async def passthrough(fs, *a, **k):
        return fs

    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=e.fake_llm), \
         patch("totalreclaw.agent.lifecycle.detect_and_resolve_contradictions", new=passthrough), \
         patch("totalreclaw.agent.lifecycle.apply_pin_guard", new=passthrough), \
         patch("totalreclaw.embedding.is_model_available_locally", return_value=False), \
         patch("totalreclaw.embedding.get_embedding", return_value=None), \
         patch.object(hooks, "_get_hermes_llm_config", return_value=object()):
        yield e


def _queue(n, attempts=0, crystal=False):
    for i in range(n):
        assert pending_drain.enqueue_messages(
            "0xabc", [{"role": "user", "content": f"{i} {USER4}"}, {"role": "assistant", "content": ASSIST4}],
            session_id=f"s{i}", attempts=attempts, crystal=crystal, vault=QUEUE_VAULT)


def _work(env, **kw):
    return drain_worker.DrainWorker(gap_s=0, active_window_s=0, requeue_sleep_s=0, **kw).run_until_idle(env.state)


def _queued(env):
    return pending_drain.drain_pending("0xabc", path=env.path, with_meta=True, vault=QUEUE_VAULT)


def _notice(env):
    return env.state.get_quota_warning() or ""


@pytest.mark.parametrize("answer", [*NO_MODEL, "outage"])
def test_queued_conversations_wait_while_the_model_cannot_be_used(env, answer):
    env.answer = answer
    _queue(3, attempts=4, crystal=True)
    with patch.object(hooks, "_session_debrief") as debrief:
        assert _work(env) == 0
    debrief.assert_not_called()
    assert "wait" in _notice(env) and "caught up" not in _notice(env)
    # No model: one call and stop. An outage is tried again a few times.
    assert len(env.llm_calls) == (6 if answer == "outage" else 1)
    left = _queued(env)
    assert [b["attempts"] for b in left] == [4, 4, 4] and all(b["crystal"] for b in left)


def test_the_queue_is_extracted_once_the_model_works_again(env):
    env.answer = "unavailable"
    _queue(2)
    with patch("totalreclaw.agent.lifecycle.heuristic_fallback_facts") as patterns:
        _work(env)
    patterns.assert_not_called()
    env.state.clear_quota_warning()
    env.answer, env.llm_facts = "ok", [_fact("User lives in Porto and works at Tidewater.")]
    assert _work(env) == 4
    assert "caught up" in _notice(env) and _queued(env) == []


def test_one_notice_however_often_the_queue_is_tried(env):
    env.answer = "error"
    _queue(1)
    _work(env)
    env.state.clear_quota_warning()
    _work(env)
    assert _notice(env) == ""


def test_a_refused_conversation_does_not_hold_up_the_others(env):
    env.answer = "error"
    _queue(2)
    _work(env)
    assert [b["session_id"] for b in _queued(env)] == ["s1", "s0"]


def test_the_session_start_drain_without_a_worker_keeps_the_queue(env, monkeypatch):
    env.answer = "unavailable"
    _queue(2)
    batches = pending_drain.claim_pending("0xabc", vault=QUEUE_VAULT)
    assert hooks._drain_into_state(env.state, batches) == 0
    assert len(env.llm_calls) == 1 and len(_queued(env)) == 2


@pytest.mark.parametrize("answer", NO_MODEL)
def test_a_conversation_at_session_end_is_kept_without_a_model(env, answer):
    env.answer = answer
    env.turn()
    with patch("totalreclaw.agent.lifecycle.heuristic_fallback_facts", return_value=[]):
        hooks._auto_extract_queueing(env.state, mode="full", llm_config=object())
    assert len(_queued(env)) == 1 and not env.state.has_unprocessed_messages()


def test_outages_never_drop_a_conversation(env, caplog):
    env.answer = "outage"
    with caplog.at_level(logging.WARNING):
        for _ in range(8):
            env.turn()
            env.run()
    assert "gave up" not in caplog.text
    total = sum(len(b["messages"]) for b in _queued(env)) + len(env.state.get_unprocessed_messages())
    assert total == 16


@pytest.mark.parametrize("answer, suppressed", [
    ("ok", True), (None, False), ("unavailable", False), ("error", False), ("outage", False)])
def test_remember_is_left_to_auto_extraction_only_when_it_works(env, answer, suppressed):
    from totalreclaw.hermes import tools
    from totalreclaw.write_gate import GateDecision

    if answer:
        env.answer = answer
        env.turn()
        env.run()
    env.state.clear_messages()
    said = "My locker number at the sailing club is forty two."
    env.state.add_message("user", said)
    env.state.track_pending_extract(said)
    env.client.remember = AsyncMock(return_value="f1")

    async def new(*a, **k):
        return GateDecision(action="store", match=None)

    import asyncio
    with patch("totalreclaw.write_gate.check_store", new=new):
        out = json.loads(asyncio.run(tools.remember({"text": said}, env.state)))
    assert bool(out.get("suppressed")) is suppressed, out
    assert env.client.remember.await_count == (0 if suppressed else 1)
