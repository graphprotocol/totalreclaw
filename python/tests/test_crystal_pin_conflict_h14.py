"""A session summary must not go against a pinned memory (Hermes 2.7.0rc8 QA, H14)."""
from __future__ import annotations

import logging
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from totalreclaw.agent import lifecycle, pin_check
from totalreclaw.agent.debrief import Crystal

PIN = SimpleNamespace(id="p1", text="Analytics moves to ClickHouse.", pinned=True, embedding=[1.0, 0.0])
OTHER = SimpleNamespace(id="x1", text="User likes jazz.", pinned=False, embedding=[1.0, 0.0])
REVERSAL = "User decided to cancel the move and keep analytics in Postgres."
REST = "The PgBouncer pool size advice was repeated."


def _crystal(narrative=f"{REVERSAL} {REST}", **kw):
    return Crystal(narrative=narrative, **kw)


@pytest.fixture
def run(monkeypatch):
    def _run(crystal, answers, *, found=(PIN, OTHER), recall=None, deadline=None):
        asked = []
        queue = list(answers)

        async def ask(config, pinned, parts, timeout):
            asked.append((pinned, list(parts)))
            return queue.pop(0)

        monkeypatch.setattr(lifecycle, "llm_parts_against_pin", ask)
        monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: [1.0, 0.1])
        client = SimpleNamespace(recall=recall or AsyncMock(return_value=list(found)))
        return lifecycle._drop_pin_conflicts(crystal, client, object(), deadline), asked

    return _run


def test_the_part_against_the_pin_is_dropped(run):
    c, asked = run(_crystal(key_outcomes=["Analytics stays in Postgres", "Pool size: 2x cores"]), [{0, 2}])
    assert c.narrative == REST
    assert c.key_outcomes == ["Pool size: 2x cores"]
    assert asked == [(PIN.text, [REVERSAL, REST, "Analytics stays in Postgres", "Pool size: 2x cores"])]


def test_nothing_is_stored_when_the_narrative_is_the_reversal(run):
    assert run(_crystal(REVERSAL, key_outcomes=["Pool size: 2x cores"]), [{0}])[0] is None


def test_a_summary_that_agrees_is_unchanged(run):
    c, _ = run(_crystal(open_threads=["Load test"]), [set()])
    assert c.narrative == f"{REVERSAL} {REST}" and c.open_threads == ["Load test"]


def test_no_question_without_a_pinned_memory(run):
    c, asked = run(_crystal(), [], found=(OTHER,))
    assert c is not None and asked == []


def test_no_question_about_a_pin_on_another_subject(run):
    far = SimpleNamespace(id="p2", text="User is vegetarian.", pinned=True, embedding=[0.0, 1.0])
    c, asked = run(_crystal(), [], found=(far,))
    assert c is not None and asked == []


def test_a_missing_answer_is_asked_again(run):
    c, asked = run(_crystal(), [None, {0}])
    assert c.narrative == REST and len(asked) == 2


def test_no_answer_twice_is_not_a_pass(run):
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [None, None])


def test_a_vault_that_cannot_be_read_is_not_a_pass(run):
    blocked = AsyncMock(side_effect=httpx.ConnectError("down"))
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [], recall=blocked)


def test_the_summary_is_kept_after_an_error_of_our_own(run):
    broken = AsyncMock(side_effect=RuntimeError("bug"))
    assert run(_crystal(), [], recall=broken)[0] is not None


def test_no_question_after_the_time_limit(run):
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [set()], deadline=time.monotonic())


def test_only_the_closest_pins_are_asked(run):
    pins = [SimpleNamespace(id=f"p{i}", text=f"Pin {i}", pinned=True, embedding=[1.0, i / 10]) for i in range(6)]
    _, asked = run(_crystal(), [set()] * 6, found=pins)
    assert len(asked) == lifecycle.CRYSTAL_PIN_MAX_FACTS


def test_the_log_holds_no_memory_text(run, caplog):
    caplog.set_level(logging.DEBUG, logger="totalreclaw")
    run(_crystal(), [{0}])
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [None, None])
    assert "p1" in caplog.text
    for text in (PIN.text, REVERSAL, REST):
        assert text not in caplog.text


@pytest.mark.parametrize("reply, want", [
    ('{"conflicts": [1, 3]}', {0, 2}),
    ('{"conflicts": ["2"]}', {1}),
    ('```json\n{"conflicts": []}\n```', set()),
    ('{"conflicts": [4]}', None),
    ('{"conflicts": [true]}', None),
    ('{"conflicts": 1}', None),
    ("[1]", None),
    ("no conflicts", None),
    (None, None),
])
def test_reply_parser(reply, want):
    assert pin_check._parse_parts(reply, 3) == want


async def test_no_question_without_a_model():
    assert await pin_check.llm_parts_against_pin(None, PIN.text, [REVERSAL]) is None


def test_the_stored_summary_went_through_the_check(monkeypatch):
    """session_debrief stores what the check returns, and says why it stored nothing."""
    remembered = []

    async def remember(text, **kw):
        remembered.append(text)
        return "f1"

    async def crystal(*a, **kw):
        return _crystal()

    client = SimpleNamespace(remember=remember)
    state = SimpleNamespace(
        is_configured=lambda: True, get_client=lambda: client, session_id="s1",
        get_all_messages=lambda: [{"role": "user", "content": "x"}] * 8,
    )
    monkeypatch.setattr(lifecycle, "generate_crystal", crystal)
    monkeypatch.setattr(lifecycle, "_last_message_time", lambda s: None)
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, cfg, deadline: _crystal(REST))
    assert lifecycle.session_debrief(state) == ["f1"] and remembered == [REST]
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, cfg, deadline: None)
    why: list[str] = []
    assert lifecycle.session_debrief(state, skip_reasons=why) == [] and why == ["pinned"]


# -- a summary that could not be checked waits in the retry queue ------------


def _unanswered(c, client, cfg, deadline):
    raise lifecycle.PinUnchecked


@pytest.fixture
def queued(monkeypatch, tmp_path):
    """A session end whose pin check got no answer; returns what drains it."""
    from totalreclaw.agent.pending_store import PendingStoreQueue

    queue = PendingStoreQueue(tmp_path / "q.sealed", b"k" * 32, "0x" + "1" * 40)
    stored: list[dict] = []
    notices: list[str] = []

    async def remember_batch(facts, **kw):
        stored.extend(facts)
        return [f"id{i}" for i in range(len(facts))]

    async def crystal(*a, **kw):
        return _crystal()

    client = SimpleNamespace(pending_store=queue, remember_batch=remember_batch)
    state = SimpleNamespace(
        is_configured=lambda: True, get_client=lambda: client, session_id="s1",
        get_all_messages=lambda: [{"role": "user", "content": "x"}] * 8,
        push_quota_notice=notices.append, set_quota_warning=notices.append,
    )
    monkeypatch.setattr(lifecycle, "generate_crystal", crystal)
    monkeypatch.setattr(lifecycle, "_last_message_time", lambda s: None)
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", _unanswered)
    monkeypatch.setattr(lifecycle, "_settle_before_gate", lambda c: True)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: [1.0, 0.1])
    why: list[str] = []
    assert lifecycle.session_debrief(state, skip_reasons=why) == []
    assert why == ["waiting"] and queue.count() == 1
    return SimpleNamespace(state=state, client=client, queue=queue, stored=stored, notices=notices)


def _drain(q):
    return lifecycle.drain_pending_stores(q.state, q.client)


def test_the_waiting_summary_is_checked_then_stored(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, cfg, deadline: _crystal(REST))
    assert _drain(queued) == 1
    assert [f["text"] for f in queued.stored] == [REST]
    assert "pin_unchecked" not in queued.stored[0]
    assert queued.queue.count() == 0


def test_the_waiting_summary_against_the_pin_is_dropped(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, cfg, deadline: None)
    assert _drain(queued) == 0 and queued.stored == [] and queued.queue.count() == 0


def test_the_waiting_summary_is_not_stored_unchecked_and_the_user_is_told(queued):
    for _ in range(lifecycle._DRAIN_MAX_ATTEMPTS - 1):
        assert _drain(queued) == 0
        assert queued.queue.count() == 1 and queued.notices == []
    assert _drain(queued) == 0
    assert queued.stored == [] and queued.queue.count() == 0
    assert len(queued.notices) == 1 and "pinned" in queued.notices[0]
    assert REVERSAL not in queued.notices[0]
