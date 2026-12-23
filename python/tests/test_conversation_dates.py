"""The extraction LLM is told when the conversation took place, so memories hold
calendar dates instead of "tomorrow"."""
from __future__ import annotations

import json
import sys
import types
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

import pytest

from tests.test_write_gate import LaggyClient, _plugin_state
from totalreclaw.agent import _text, debrief, extraction, lifecycle
from totalreclaw.agent._text import conversation_date_note
from totalreclaw.agent.llm_client import LLMConfig
from totalreclaw.agent.state import AgentState
from totalreclaw.hermes import hooks, import_tools

CASES = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/conversation-date-note-v1.json").read_text("utf-8")
)["cases"]
CONFIG = LLMConfig(api_key="k", base_url="https://llm.invalid/v1", model="m", api_format="openai")
CHAT = [
    {"role": "user", "content": "My dentist appointment is tomorrow at ten."},
    {"role": "assistant", "content": "Good luck."},
] * 4
JUNE_1 = "Thursday, 01 June 2023"


@pytest.fixture(params=["core", "older core"])
def either_core(request, monkeypatch):
    if request.param == "older core":
        monkeypatch.delattr(_text.totalreclaw_core, "conversation_date_note", raising=False)
    elif not hasattr(_text.totalreclaw_core, "conversation_date_note"):
        pytest.skip("installed core predates conversation_date_note")


@pytest.fixture
def user_in(monkeypatch):
    def set_zone(name):
        module = types.ModuleType("hermes_time")
        module.now = lambda: datetime.now(ZoneInfo(name))
        monkeypatch.setitem(sys.modules, "hermes_time", module)

    return set_zone


@pytest.mark.parametrize("case", [c for c in CASES if c["note"]], ids=lambda c: c["date"])
def test_shared_vectors(case, either_core):
    assert conversation_date_note(case["date"]) == case["note"]


@pytest.mark.parametrize("bad", ["", "soon", "2023-02-29", 5, "9999-99-99T00:00:00Z"])
def test_an_unreadable_time_adds_nothing(bad, either_core):
    assert conversation_date_note(bad) == ""


def test_the_date_is_the_users_own(user_in, either_core):
    late_evening = "2023-06-02T03:30:00+00:00"
    user_in("America/New_York")
    assert JUNE_1 in conversation_date_note(late_evening)
    assert JUNE_1 in conversation_date_note("2023-06-02T03:30:00Z")
    user_in("Europe/Lisbon")
    assert "Friday, 02 June 2023" in conversation_date_note(late_evening)


def test_without_hermes_the_machine_zone_is_used(monkeypatch):
    monkeypatch.setitem(sys.modules, "hermes_time", None)
    today = datetime.now().astimezone()
    assert f"{today:%d}" in conversation_date_note() and str(today.year) in conversation_date_note()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["turn", "full"])
async def test_the_saving_prompt_starts_with_the_date(mode):
    seen = AsyncMock(return_value='{"topics": [], "facts": []}')
    with patch.object(extraction, "chat_completion", seen):
        await extraction.extract_facts_llm(CHAT, mode=mode, llm_config=CONFIG, said_at="2023-06-01T12:00:00Z")
        await extraction.extract_facts_compaction(CHAT, llm_config=CONFIG, said_at="2023-06-01T12:00:00Z")
        await extraction.extract_facts_llm(CHAT, mode=mode, llm_config=CONFIG)
    dated, compaction, live = [c.args[2] for c in seen.await_args_list]
    for prompt in (dated, compaction):
        assert f"\n\n[This conversation took place on {JUNE_1}." in prompt
        assert prompt.index(JUNE_1) < prompt.index("[user]: My dentist")
    assert str(datetime.now().year) in live


@pytest.mark.asyncio
async def test_a_very_short_chat_is_still_skipped():
    seen = AsyncMock(return_value="{}")
    with patch.object(extraction, "chat_completion", seen):
        assert await extraction.extract_facts_llm([{"role": "user", "content": "ok"}], llm_config=CONFIG) == []
    seen.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_session_summary_gets_the_date():
    seen = AsyncMock(return_value="null")
    with patch.object(debrief, "chat_completion", seen), patch.object(debrief, "detect_llm_config", return_value=CONFIG):
        await debrief.generate_crystal(CHAT, [], said_at="2023-06-01T12:00:00Z")
        await debrief.generate_debrief(CHAT, [], said_at="2023-06-01T12:00:00Z")
    assert [JUNE_1 in c.args[2] for c in seen.await_args_list] == [True, True]


@pytest.mark.asyncio
async def test_an_imported_chat_keeps_its_own_date():
    seen = AsyncMock(return_value='{"topics": [], "facts": []}')
    with patch("totalreclaw.agent.llm_client.chat_completion", seen), \
         patch.object(import_tools, "_read_hermes_llm_config", return_value=CONFIG):
        extract = import_tools._make_extractor(None)
        await extract(CHAT, "2023-06-01T12:00:00Z")
        await extract(CHAT, "last spring")
        await extract(CHAT, "")
    dated, vague, undated = [c.args[2] for c in seen.await_args_list]
    assert JUNE_1 in dated
    assert "(Conversation timestamp: last spring)" in vague and "took place on" not in vague
    assert "took place on" not in undated and "timestamp" not in undated


def test_an_idle_chat_is_dated_by_its_last_turn(monkeypatch):
    state = AgentState()
    assert state.last_message_time() is None
    state.note_activity()
    a_day_later = state._last_activity + 86_400
    monkeypatch.setattr("totalreclaw.agent.state.time.monotonic", lambda: a_day_later)
    said = datetime.fromisoformat(state.last_message_time())
    assert abs(datetime.now(timezone.utc) - timedelta(days=1) - said) < timedelta(seconds=5)


@pytest.fixture
def prompts(monkeypatch):
    """User prompts sent to the LLM by the real save paths, by kind."""
    sent = {"facts": [], "summary": []}

    async def facts(config, system, user, **_):
        sent["facts"].append(user)
        return '{"topics": [], "facts": []}'

    async def summary(config, system, user, **_):
        sent["summary"].append(user)
        return "null"

    monkeypatch.setattr(extraction, "chat_completion", facts)
    monkeypatch.setattr(debrief, "chat_completion", summary)
    for module in (debrief, lifecycle):
        monkeypatch.setattr(module, "detect_llm_config", lambda *a, **k: CONFIG)
    monkeypatch.setattr(hooks, "_get_hermes_llm_config", lambda *a, **k: CONFIG)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda text: [1.0, 0.0])
    return sent


@pytest.fixture
def state(monkeypatch):
    state = _plugin_state(LaggyClient())
    # The last turn of this chat was in May; the queued batch below is from June.
    monkeypatch.setattr(type(state), "last_message_time", lambda self: "2023-05-04T12:00:00Z")
    return state


MAY_4 = "Thursday, 04 May 2023"


def test_a_live_chat_and_its_summary_are_dated_by_the_last_turn(prompts, state):
    for m in CHAT:
        state.add_message(m["role"], m["content"])
    lifecycle.auto_extract(state, mode="full", llm_config=CONFIG)
    lifecycle.session_debrief(state)
    assert [MAY_4 in p for p in prompts["facts"]] == [True]
    assert [MAY_4 in p for p in prompts["summary"]] == [True]


@pytest.mark.usefixtures("queue_vault")
def test_a_queued_chat_and_its_summary_keep_their_own_date(prompts, state, tmp_path, monkeypatch):
    monkeypatch.setattr("totalreclaw.agent.pending_drain._pending_path", lambda: tmp_path / "pending.jsonl")
    hooks._deferred_crystals_done.clear()
    hooks._drain_batches(state, [
        {"messages": CHAT, "session_id": "june", "crystal": True, "source_at": "2023-06-01T12:00:00Z"},
    ])
    assert [JUNE_1 in p for p in prompts["facts"]] == [True]
    assert [JUNE_1 in p for p in prompts["summary"]] == [True]
