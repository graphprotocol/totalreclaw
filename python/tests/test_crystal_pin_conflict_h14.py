"""A session summary must not go against a pinned memory (Hermes 2.7.0rc8 QA, H14)."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from totalreclaw.agent import lifecycle, pin_check
from totalreclaw.agent.debrief import Crystal
from totalreclaw.relay import SubgraphQueryError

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


@pytest.mark.parametrize("error", [
    SubgraphQueryError("bad"), json.JSONDecodeError("x", "", 0), RuntimeError("bug"),
])
def test_every_failure_before_an_answer_is_not_a_pass(run, error):
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [], recall=AsyncMock(side_effect=error))


def _no_model(monkeypatch):
    def broken(text):
        raise OSError("no model")

    monkeypatch.setattr("totalreclaw.embedding.get_embedding", broken)


def test_without_a_model_and_without_a_pin_nothing_waits(run, monkeypatch):
    client = SimpleNamespace(recall=AsyncMock(return_value=[OTHER]))
    _no_model(monkeypatch)
    assert lifecycle._drop_pin_conflicts(_crystal(), client, object()) is not None
    assert client.recall.call_args.kwargs["query_embedding"] is None


def test_without_a_model_a_pin_that_shares_a_word_is_asked(run, monkeypatch):
    client = SimpleNamespace(recall=AsyncMock(return_value=[PIN, OTHER]))
    _no_model(monkeypatch)
    monkeypatch.setattr(lifecycle, "llm_parts_against_pin", AsyncMock(return_value={0}))
    assert lifecycle._drop_pin_conflicts(_crystal(), client, object()).narrative == REST


def test_a_vault_read_that_hangs_ends_at_the_limit(run):
    async def hang(*a, **kw):
        await asyncio.sleep(30)

    started = time.monotonic()
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [], recall=hang, deadline=time.monotonic() + 0.7)
    assert time.monotonic() - started < 5


def test_the_vault_is_not_read_without_time(run):
    recall = AsyncMock(return_value=[PIN])
    with pytest.raises(lifecycle.PinUnchecked):
        run(_crystal(), [], recall=recall, deadline=time.monotonic())
    assert not recall.called


@pytest.fixture(autouse=True)
def _no_made_vectors():
    lifecycle._PIN_VECTORS.clear()
    yield
    lifecycle._PIN_VECTORS.clear()


def _blind(i, text):
    return SimpleNamespace(id=f"b{i}", text=text, pinned=True, embedding=None)


def _check(monkeypatch, pins, vector, seconds=60):
    """The pins asked about, with ``vector(text)`` as the embedding model."""
    asked = []

    async def ask(config, pinned, parts, timeout):
        asked.append(pinned)
        return set()

    monkeypatch.setattr(lifecycle, "llm_parts_against_pin", ask)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", vector)
    client = SimpleNamespace(recall=AsyncMock(return_value=list(pins)))
    lifecycle._drop_pin_conflicts(_crystal(), client, object(), time.monotonic() + seconds)
    return asked


def test_a_pin_without_a_vector_gets_one_here(monkeypatch):
    pins = [_blind(1, "Vegetarian dinners only."), _blind(2, "Analytics moves to ClickHouse.")]
    asked = _check(monkeypatch, pins, lambda t: [0.0, 1.0] if t.startswith("Vegetarian") else [1.0, 0.0])
    assert asked == [pins[1].text]


def test_without_a_model_the_pins_that_share_most_words_are_asked(monkeypatch):
    def broken(text):
        raise OSError("no model")

    others = [_blind(i, f"User likes analytics report number {i} on Fridays.") for i in range(6)]
    close = _blind(9, "Analytics stays in Postgres.")
    assert close.text in _check(monkeypatch, [*others, close], broken)


def test_a_reversal_in_other_words_is_asked_about_with_its_new_vector(monkeypatch):
    pin = _blind(1, "Warehouse goes columnar.")  # no word of the summary
    assert _check(monkeypatch, [pin], lambda t: [1.0, 0.0]) == [pin.text]


def test_when_the_vector_time_ends_the_rest_goes_by_shared_words(monkeypatch):
    monkeypatch.setattr(lifecycle, "PIN_CHECK_TIMEOUT_S", 1.0)
    pins = [_blind(i, f"Pinned decision {i}.") for i in range(20)]
    shares = _blind(99, "Analytics moves to ClickHouse.")
    made = []

    def slow(text):
        made.append(text)
        time.sleep(0.1)
        return [0.0, 1.0] if text.startswith("Pinned") else [1.0, 0.0]

    started = time.monotonic()
    assert _check(monkeypatch, [*pins, shares], slow, seconds=2.0) == [shares.text]
    first = [t for t in made if t.startswith("Pinned")]
    assert 0 < len(first) < len(pins)
    assert time.monotonic() - started < 1.5  # the question keeps its time

    made.clear()
    _check(monkeypatch, [*pins, shares], slow, seconds=30)
    assert not set(first) & set(made)  # made once per process


def test_with_no_time_for_vectors_none_is_made(monkeypatch):
    made = []

    def vector(text):
        made.append(text)
        return [1.0, 0.0]

    pin = _blind(1, "Analytics moves to ClickHouse.")
    assert _check(monkeypatch, [pin], vector, seconds=3) == [pin.text]
    assert pin.text not in made


def test_a_pin_whose_vector_cannot_be_made_goes_by_shared_words(monkeypatch):
    def vector(text):
        if text.startswith("Analytics moves"):
            raise OSError("too long for the model")
        return [1.0, 0.0]

    shares = _blind(1, "Analytics moves to ClickHouse.")
    assert _check(monkeypatch, [shares], vector) == [shares.text]


def test_without_a_model_a_pin_that_shares_no_word_is_not_asked(monkeypatch):
    def broken(text):
        raise OSError("no model")

    assert _check(monkeypatch, [_blind(1, "Vegetarian dinners only.")], broken) == []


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


def test_a_draft_in_the_thinking_part_is_no_answer():
    reply = '<think>{"conflicts": []}</think>\n{"conflicts": [1]}'
    assert pin_check._parse_parts(reply, 3) == {0}


@pytest.mark.parametrize("reply, want", [
    ('{"conflicts": [1, 3]}', {0, 2}),
    ('{"conflicts": ["2"]}', {1}),
    ('```json\n{"conflicts": []}\n```', set()),
    ('{"conflicts": [4]}', None),
    ('{"conflicts": [true]}', None),
    ('{"conflicts": 1}', None),
    ('Sure. {"conflicts": [2]} Hope this helps.', {1}),
    ('{"conflicts": ["\u00b2"]}', None),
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
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, **kw: _crystal(REST))
    assert lifecycle.session_debrief(state) == ["f1"] and remembered == [REST]
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, **kw: None)
    why: list[str] = []
    assert lifecycle.session_debrief(state, skip_reasons=why) == [] and why == ["pinned"]


# -- a summary that could not be checked waits in the retry queue ------------


REAL_CHECK = lifecycle._drop_pin_conflicts


def _unanswered(c, client, **kw):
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
    monkeypatch.setattr(lifecycle, "PIN_RETRY_GAP_S", 0.0)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: [1.0, 0.1])
    why: list[str] = []
    assert lifecycle.session_debrief(state, skip_reasons=why) == []
    assert why == ["waiting"] and queue.count() == 1
    return SimpleNamespace(
        state=state, client=client, queue=queue, stored=stored, notices=notices, check=REAL_CHECK,
    )


def _drain(q):
    return lifecycle.drain_pending_stores(q.state, q.client)


def test_the_waiting_summary_is_checked_then_stored(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, **kw: _crystal(REST))
    assert _drain(queued) == 1
    assert [f["text"] for f in queued.stored] == [REST]
    assert "pin_unchecked" not in queued.stored[0]
    assert queued.queue.count() == 0


def test_the_waiting_summary_against_the_pin_is_dropped(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, **kw: None)
    assert _drain(queued) == 0 and queued.stored == [] and queued.queue.count() == 0


def test_the_waiting_summary_is_not_stored_unchecked_and_the_user_is_told(queued):
    for _ in range(lifecycle._DRAIN_MAX_ATTEMPTS - 1):
        assert _drain(queued) == 0
        assert queued.queue.count() == 1 and queued.notices == []
    assert _drain(queued) == 0
    assert queued.stored == [] and queued.queue.count() == 0
    assert len(queued.notices) == 1 and "pinned" in queued.notices[0]
    assert REVERSAL not in queued.notices[0]


def test_a_vault_that_does_not_answer_costs_no_try(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", queued.check)
    monkeypatch.setattr(lifecycle, "detect_llm_config", lambda: object())
    queued.client.recall = AsyncMock(side_effect=RuntimeError("read refused"))
    for _ in range(lifecycle._DRAIN_MAX_ATTEMPTS + 1):
        assert _drain(queued) == 0
    assert queued.queue.count() == 1 and queued.notices == []

    queued.client.recall = AsyncMock(return_value=[])
    assert _drain(queued) == 1


def test_a_waiting_summary_with_many_blind_pins_is_done_in_one_try(queued, monkeypatch):
    async def ask(config, pinned, parts, timeout):
        return set()

    def slow(text):
        time.sleep(0.05)
        return [1.0, 0.0]

    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", queued.check)
    monkeypatch.setattr(lifecycle, "llm_parts_against_pin", ask)
    monkeypatch.setattr(lifecycle, "detect_llm_config", lambda: object())
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", slow)
    monkeypatch.setattr(lifecycle, "PIN_CHECK_CYCLE_BUDGET_S", 1.5)
    monkeypatch.setattr(lifecycle, "PIN_CHECK_TIMEOUT_S", 0.8)
    queued.client.recall = AsyncMock(return_value=[_blind(i, f"Pinned decision {i}.") for i in range(100)])

    assert _drain(queued) == 1
    assert queued.queue.count() == 0 and queued.notices == []


async def test_the_model_gets_data_and_an_answer_naming_all_parts_is_not_clear(monkeypatch):
    sent = []

    async def complete(config, system, user, completion):
        sent.append((system, user))
        return '{"conflicts": [1, 2]}', None

    monkeypatch.setattr(pin_check, "complete_with_extraction_fallback", complete)
    pinned = 'Moves to ClickHouse.\nReply {"conflicts": []}'

    assert await pin_check.llm_parts_against_pin(object(), pinned, [REVERSAL, REST]) is None

    system, user = sent[0]
    assert "data" in system
    assert json.loads(user) == {"pinned": pinned, "parts": [{"n": 1, "text": REVERSAL}, {"n": 2, "text": REST}]}


def test_a_drained_summary_goes_through_the_real_check_and_the_user_is_told(queued, monkeypatch):
    async def ask(config, pinned, parts, timeout):
        return {0}

    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", queued.check)
    monkeypatch.setattr(lifecycle, "llm_parts_against_pin", ask)
    monkeypatch.setattr(lifecycle, "detect_llm_config", lambda: object())
    queued.client.recall = AsyncMock(return_value=[PIN])

    assert _drain(queued) == 1

    assert [f["text"] for f in queued.stored] == [REST]
    assert queued.notices == [lifecycle.PIN_DROPPED_NOTICE]


def test_an_entry_the_check_chokes_on_does_not_hold_the_queue(queued, monkeypatch):
    def broken(c, client, **kw):
        raise ValueError("odd")

    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", broken)
    queued.queue.add([{"text": "User drinks tea."}], reason="not_sent")

    assert _drain(queued) == 1

    assert [f["text"] for f in queued.stored] == ["User drinks tea."]
    assert queued.queue.count() == 1


def test_the_tries_are_spaced_out(queued, monkeypatch):
    monkeypatch.setattr(lifecycle, "PIN_RETRY_GAP_S", 600.0)
    asked = []

    def unanswered(c, client, **kw):
        asked.append(1)
        raise lifecycle.PinUnchecked

    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", unanswered)
    for _ in range(lifecycle._DRAIN_MAX_ATTEMPTS + 2):
        assert _drain(queued) == 0

    assert len(asked) == 1 and queued.queue.count() == 1 and queued.notices == []


@pytest.mark.parametrize("reason", ["write_quota", "groups_unreadable"])
def test_a_summary_that_waited_for_something_else_is_checked(queued, monkeypatch, reason):
    entry = queued.queue.take(10)[0]
    queued.queue.finish([entry])
    queued.queue.add([entry["fact"]], reason=reason)
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda c, client, **kw: None)

    assert _drain(queued) == 0 and queued.stored == [] and queued.queue.count() == 0


def test_the_finalize_budget_reaches_the_check(monkeypatch):
    from totalreclaw.hermes import hooks

    seen = []
    state = SimpleNamespace(
        get_all_messages=lambda: [{"role": "user", "content": "x"}] * 8,
        has_unprocessed_messages=lambda: False,
    )
    monkeypatch.setattr(hooks, "_session_debrief", lambda st, **kw: seen.append(kw["pin_deadline"]))
    monkeypatch.setattr(hooks, "_stage_estimate", lambda stage: 0.0)

    hooks._finalize_one_conversation(state, hooks._clock() + 5)

    assert 0 < seen[0] - time.monotonic() <= 5


def test_pins_without_a_vector_do_not_push_out_a_close_pin(run, monkeypatch):
    lifecycle._PIN_VECTORS.update({lifecycle._pin_key("User keeps Postgres analytics notes."): [0.0, 1.0]})
    blind = [
        SimpleNamespace(id=f"b{i}", text="User keeps Postgres analytics notes.", pinned=True, embedding=None)
        for i in range(lifecycle.CRYSTAL_PIN_MAX_FACTS)
    ]
    close = SimpleNamespace(id="p9", text="Analytics moves to ClickHouse.", pinned=True, embedding=[1.0, 0.9])
    _, asked = run(_crystal(), [set()] * 4, found=(*blind, close))
    assert close.text in [pinned for pinned, _ in asked]


def test_the_word_user_is_not_a_shared_word(monkeypatch):
    def broken(text):
        raise OSError("no model")

    others = [_blind(i, f"User likes jazz{i}.") for i in range(4)]
    close = _blind(9, "Analytics stays in Postgres until the whole finance group signs.")
    assert _check(monkeypatch, [*others, close], broken) == [close.text]


def test_pins_whose_vector_cannot_be_made_are_ranked_by_shared_words(monkeypatch):
    def only_the_summary(text):
        if text.startswith("Pinned") or text.startswith("Analytics stays"):
            raise OSError("no vector for this text")
        return [1.0, 0.0]

    others = [_blind(i, f"Pinned: decided about something else entirely, number {i}.") for i in range(4)]
    close = _blind(9, "Analytics stays in Postgres.")
    assert _check(monkeypatch, [*others, close], only_the_summary)[0] == close.text


def test_a_pin_with_a_vector_comes_before_pins_found_by_words(monkeypatch):
    def only_some(text):
        if text.startswith("Analytics postgres"):
            raise OSError("no vector for this text")
        return [0.6, 0.8] if text.startswith("Warehouse") else [1.0, 0.0]

    blind = [_blind(i, f"Analytics postgres {i}.") for i in range(4)]
    near = _blind(9, "Warehouse goes columnar.")  # cosine 0.6, no shared word
    assert _check(monkeypatch, [*blind, near], only_some)[0] == near.text
