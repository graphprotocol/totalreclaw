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

from tests.conftest import QUEUE_VAULT, queue_file, queue_text  # noqa: F401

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
    monkeypatch.setattr(drain_worker, "_told_waiting", False)
    monkeypatch.setattr(pending_drain, "_told_dropped", False)
    monkeypatch.setattr(pending_drain, "_dropped", [])
    monkeypatch.setattr(pending_drain, "_unreleased", {})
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


def _sessions(env):
    return [json.loads(line).get("session_id") for line in queue_text(env.path).splitlines()]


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
    # A refusal can be about one conversation: up to three are tried.
    assert len(env.llm_calls) == {"outage": 6, "unavailable": 1}.get(answer, 3)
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


@pytest.mark.parametrize("bad", ["empty", "error", "outage"])
def test_one_bad_conversation_does_not_block_the_others(env, bad):
    real = env.fake_llm

    async def llm(messages, *a, outcome=None, **k):
        env.answer = bad if messages[0]["content"].startswith("0 ") else "ok"
        return await real(messages, *a, outcome=outcome, **k)

    _queue(3)
    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=llm):
        for _ in range(3):
            _work(env, max_requeue_retries=1)
    assert [b["session_id"] for b in _queued(env)] == ["s0"]


@pytest.mark.parametrize("llm", [None, "raise"])
def test_a_batch_stays_queued_when_nothing_says_it_was_looked_at(env, llm):
    async def fake(*a, **k):
        if llm == "raise":
            raise RuntimeError("boom")
        return []

    _queue(1)
    with patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=fake):
        assert _work(env) == 0
    assert len(_queued(env)) == 1


@pytest.mark.parametrize("answer, works", [("error", False), ("ok", True)])
def test_the_drain_tells_the_live_session_whether_extraction_works(env, answer, works):
    env.state._extraction_works = not works
    env.answer = answer
    _queue(1)
    _work(env)
    assert env.state._extraction_works is works


def test_a_give_back_that_did_not_take_is_done_before_the_next_claim(env, monkeypatch):
    _queue(1)
    (batch,) = pending_drain.claim_pending("0xabc", vault=QUEUE_VAULT)
    lock = pending_drain.file_lock

    def busy(*a, **k):
        raise pending_drain.LockBusy("busy")

    monkeypatch.setattr(pending_drain, "file_lock", busy)
    assert not pending_drain.release_record(batch["token"], vault=QUEUE_VAULT)
    monkeypatch.setattr(pending_drain, "file_lock", lock)
    assert len(pending_drain.claim_pending("0xabc", vault=QUEUE_VAULT)) == 1
    assert json.loads(queue_text(env.path).splitlines()[0])["claims"] == 1


def test_the_user_is_told_once_when_the_queue_limit_drops_conversations(env, monkeypatch):
    monkeypatch.setattr(pending_drain, "MAX_RECORDS", 1)
    env.answer = "unavailable"
    _queue(3)
    _work(env)
    assert "were dropped" in _notice(env)
    env.state.clear_quota_warning()
    _queue(1)
    _work(env)
    assert "were dropped" not in _notice(env)


def test_outages_do_not_use_up_the_tries_of_a_cut_off_reply(env, caplog):
    with caplog.at_level(logging.WARNING):
        for answer in ("outage", "outage", "truncated"):
            env.answer = answer
            env.turn()
            env.run()
    assert "gave up" not in caplog.text


# -- #1098 ------------------------------------------------------------------------


def _refusing(env, bad):
    real = env.fake_llm

    async def llm(messages, *a, outcome=None, **k):
        env.answer = "error" if messages[0]["content"].split()[0] in bad else "ok"
        return await real(messages, *a, outcome=outcome, **k)

    return patch("totalreclaw.agent.lifecycle.extract_facts_llm", new=llm)


@pytest.mark.parametrize("inline", [False, True], ids=["worker", "inline"])
def test_refused_conversations_do_not_hide_a_good_one_and_are_dropped(env, inline):
    def run():
        if not inline:
            return _work(env)
        return hooks._drain_into_state(
            env.state, pending_drain.claim_pending("0xabc", vault=QUEUE_VAULT))

    _queue(2)
    pending_drain.enqueue_messages(
        "0xabc", [{"role": "user", "content": f"good {USER4}"}], session_id="good", vault=QUEUE_VAULT)
    with _refusing(env, {"0", "1"}):
        assert run() > 0
        assert _sessions(env) == ["s0", "s1"]
        for _ in range(2):
            env.state.clear_quota_warning()
            pending_drain.enqueue_messages(
                "0xabc", [{"role": "user", "content": f"good {USER4}"}], vault=QUEUE_VAULT)
            run()
    assert _queued(env) == [] and "was dropped" in _notice(env)


def test_refused_conversations_are_kept_when_nothing_lands(env):
    _queue(5)
    env.answer = "error"
    for _ in range(4):
        _work(env)
    assert len(env.llm_calls) == 12 and len(_queued(env)) == 5


@pytest.mark.parametrize("answer", [*NO_MODEL, None, "skipped"])
def test_a_suppressed_save_is_not_lost_when_the_model_stops(env, answer):
    env.turn()
    env.run()
    assert env.state._extraction_works is True
    env.answer = answer
    env.turn()
    env.run()
    assert env.state._extraction_works is False
    if answer != "skipped":
        for _ in range(3):
            env.turn()
            env.run()
        kept = sum(len(b["messages"]) for b in _queued(env)) + len(env.state.get_unprocessed_messages())
        assert kept == 8
