"""Two chats of one gateway are active at the same time.

Hermes gives each chat its own thread; the plugin has one state for all. While
a model reads one chat, turns of the others keep coming in. Every turn must be
read once, under its own conversation.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import random
import threading
import time
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw import pii
from totalreclaw.agent import lifecycle, pending_drain
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.agent import state as state_mod
from totalreclaw.agent.debrief import Crystal
from totalreclaw.agent.extraction import ExtractedFact
from totalreclaw.hermes import drain_worker, hooks, import_tools, tools
from totalreclaw.hermes.memory_provider import TotalReclawMemoryProvider
from totalreclaw.hermes.state import PluginState
from totalreclaw.imports.adapters.types import AdapterParseResult, ConversationChunk

from tests.conftest import QUEUE_VAULT, queue_vault  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")

OWNER = "0xabc0000000000000000000000000000000000001"


def _sid(chat: str) -> str:
    return state_mod._session_id_from_host(chat)


class Gateway:
    """One state, a stand-in model that takes its time, and what was stored."""

    def __init__(self) -> None:
        with patch.dict(os.environ, {}, clear=True), patch.object(Path, "exists", return_value=False):
            self.state = PluginState()
        self.read: list[str] = []
        self.facts: list[tuple[str, str]] = []
        self.summaries: list[tuple[str, str]] = []
        self.pause = lambda: 0.0
        self.answers = lambda: True  # False: the model cannot be used now
        self.extract_gives_nothing = False
        self.reading = threading.Event()
        client = MagicMock()
        client.pending_store = None
        client.recall = AsyncMock(return_value=[])
        client._relay._session_id = None
        client._ensure_chain_id = AsyncMock(return_value=100)

        async def remember_batch(facts, source=""):
            self.facts += [(f["text"], (f.get("extra_metadata") or {}).get("session_id")) for f in facts]
            return [f"f{len(self.facts)}-{i}" for i in range(len(facts))]

        async def remember(text, **kw):
            self.summaries.append((text, (kw.get("extra_metadata") or {}).get("session_id")))
            return f"s{len(self.summaries)}"

        client.remember_batch, client.remember = remember_batch, remember
        self.state._client = client

    async def extract(self, messages, *args, **kw):
        texts = [m["content"] for m in messages if m["role"] == "user"]
        works = self.answers()
        self.reading.set()
        await asyncio.sleep(self.pause())
        if not works:
            kw["outcome"]["llm"] = "error"
            return []
        kw["outcome"]["llm"] = "ok"
        self.read += texts
        return [] if self.extract_gives_nothing else [
            ExtractedFact(text=t, type="claim", importance=7, action="ADD", confidence=0.9,
                          source="user", scope="unspecified") for t in texts
        ]

    async def crystal(self, messages, *args, **kw):
        texts = [m["content"] for m in messages if m["role"] == "user"]
        self.reading.set()
        await asyncio.sleep(self.pause())
        return Crystal(narrative=" / ".join(texts))

    def turn(self, chat: str, n: int, groups=None) -> None:
        hooks.ingest_turn(self.state, f"{chat}-turn{n}", f"ok {chat} {n}", session_id=chat, groups=groups)

    def during(self, work, then) -> None:
        """Run *work* in its own thread and *then* while the model is at it."""
        self.reading.clear()
        self.pause = lambda: 0.4
        t = threading.Thread(target=work)
        t.start()
        assert self.reading.wait(5)
        self.pause = lambda: 0.0
        then()
        t.join(20)
        assert not t.is_alive()

    def make_quiet(self, chat: str, seconds: float = 7200) -> None:
        # The wall clock only: a machine that just started has no earlier uptime.
        self.state._session_slots[chat]["_last_turn_at"] = time.time() - seconds


@pytest.fixture
def gw(monkeypatch, tmp_path):
    g = Gateway()

    async def unchanged(facts, *a, **k):
        return facts

    monkeypatch.setenv("TOTALRECLAW_SAME_FACT_JUDGE", "off")
    monkeypatch.setenv("TOTALRECLAW_PENDING_DRAIN_WORKER", "off")
    monkeypatch.setattr(lifecycle, "extract_facts_llm", g.extract)
    monkeypatch.setattr(lifecycle, "generate_crystal", g.crystal)
    monkeypatch.setattr(lifecycle, "detect_and_resolve_contradictions", unchanged)
    monkeypatch.setattr(lifecycle, "apply_pin_guard", unchanged)
    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", lambda crystal, *a, **k: crystal)
    monkeypatch.setattr(lifecycle, "_fetch_recent_memories", lambda *a, **k: [])
    monkeypatch.setattr(lifecycle, "_owner_address", lambda *a, **k: OWNER)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda *a, **k: None)
    monkeypatch.setattr(hooks, "_owner_address", lambda *a, **k: OWNER)
    for mod in (lifecycle, hooks):
        monkeypatch.setattr(mod, "_owner_addresses", lambda *a, **k: [OWNER])
    monkeypatch.setattr(hooks, "_get_hermes_llm_config", lambda *a, **k: object())
    monkeypatch.setattr(hooks, "_resolve_extraction_llm_config", lambda *a, **k: object())
    monkeypatch.setattr(hooks, "_eager_account_register", lambda *a, **k: None)
    monkeypatch.setattr(hooks, "_maybe_reconfigure_from_disk", lambda *a, **k: False)
    monkeypatch.setattr(hooks, "_recent_turns", {})
    monkeypatch.setattr(pending_drain, "_pending_path", lambda: tmp_path / "pending.jsonl")
    return g


def _queued() -> list:
    return pending_drain.drain_pending([OWNER], with_meta=True, vault=QUEUE_VAULT)


# --- the model works on one chat, a turn of another arrives ---------------


def test_a_turn_during_the_reading_of_another_chat_is_read_later(gw):
    gw.turn("A", 1), gw.turn("A", 2)
    gw.during(lambda: gw.turn("A", 3), lambda: gw.turn("B", 1))
    gw.turn("B", 2), gw.turn("B", 3)
    assert sorted(gw.facts) == sorted(
        [(f"A-turn{n}", _sid("A")) for n in (1, 2, 3)] + [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3)]
    )


def test_a_turn_during_the_reading_of_its_own_chat_is_read_later(gw):
    gw.turn("A", 1), gw.turn("A", 2)
    gw.during(lambda: gw.turn("A", 3), lambda: gw.turn("A", 4))
    gw.turn("A", 5), gw.turn("A", 6)
    assert sorted(gw.read) == [f"A-turn{n}" for n in range(1, 7)]


def test_the_summary_of_a_quiet_chat_leaves_the_others_alone(gw):
    for n in range(1, 5):
        gw.turn("C", n)
    gw.turn("A", 1)
    gw.make_quiet("C")
    gw.during(lambda: gw.turn("A", 2), lambda: gw.turn("B", 1))
    gw.turn("A", 3), gw.turn("B", 2), gw.turn("B", 3)
    assert gw.summaries == [("C-turn1 / C-turn2 / C-turn3 / C-turn4", _sid("C"))]
    assert sorted(gw.read) == sorted(
        [f"C-turn{n}" for n in range(1, 5)] + [f"{c}-turn{n}" for c in "AB" for n in (1, 2, 3)]
    )


def test_a_quiet_chat_that_speaks_again_during_its_summary_keeps_the_new_turn(gw):
    for n in range(1, 5):
        gw.turn("C", n)
    gw.turn("A", 1)
    gw.make_quiet("C")
    gw.during(lambda: gw.turn("A", 2), lambda: gw.turn("C", 5))
    gw.turn("C", 6), gw.turn("C", 7)
    assert [s for s, _ in gw.summaries] == ["C-turn1 / C-turn2 / C-turn3 / C-turn4"]
    assert sorted(gw.read) == [f"C-turn{n}" for n in range(1, 8)]


def test_the_summary_of_the_earlier_part_of_a_chat_leaves_the_others_alone(gw):
    for n in range(1, 5):
        gw.turn("A", n)
    gw.state._last_turn_at -= 7200
    gw.during(lambda: gw.turn("A", 5), lambda: gw.turn("B", 1))
    gw.turn("A", 6), gw.turn("A", 7), gw.turn("B", 2), gw.turn("B", 3)
    assert gw.summaries == [("A-turn1 / A-turn2 / A-turn3 / A-turn4", _sid("A"))]
    assert sorted(gw.read) == sorted([f"A-turn{n}" for n in range(1, 8)] + [f"B-turn{n}" for n in (1, 2, 3)])


def test_a_turn_during_the_end_of_a_session_is_kept(gw):
    for n in range(1, 5):
        gw.turn("A", n)
    gw.during(lambda: hooks.on_session_finalize(gw.state, session_id="A"), lambda: gw.turn("B", 1))
    hooks.on_session_reset(gw.state, session_id="A2", old_session_id="A", new_session_id="A2")
    gw.turn("B", 2), gw.turn("B", 3)
    assert gw.summaries == [("A-turn1 / A-turn2 / A-turn3 / A-turn4", _sid("A"))]
    assert sorted(gw.facts)[-3:] == [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3)]


@pytest.mark.parametrize("answers", [True, False])
def test_a_session_that_ends_during_the_reading_of_another_chat(gw, answers):
    gw.turn("B", 1), gw.turn("B", 2)
    for n in range(1, 5):
        gw.turn("A", n)
    first = iter([answers])
    gw.answers = lambda: next(first, True)  # False: the reading of B fails, the rest works
    gw.during(lambda: gw.turn("B", 3),
              lambda: (gw.turn("B", 4), hooks.on_session_finalize(gw.state, session_id="A")))
    left = [(m["content"], b["session_id"]) for b in _queued() for m in b["messages"] if m["role"] == "user"]
    assert sorted(f for f in gw.facts + left if f[0][0] == "B") == [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3, 4)]


def test_new_in_the_live_chat_drops_that_chat_only(gw):
    gw.turn("B", 1), gw.turn("A", 1)
    hooks.on_session_reset(gw.state, session_id="A2", old_session_id="A", new_session_id="A2")
    gw.turn("A2", 1), gw.turn("A2", 2), gw.turn("A2", 3), gw.turn("B", 2), gw.turn("B", 3)
    assert sorted(gw.facts) == sorted(
        [(f"A2-turn{n}", _sid("A2")) for n in (1, 2, 3)] + [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3)])


def test_an_earlier_part_that_is_too_short_for_a_summary_stays_in_the_chat(gw):
    gw.extract_gives_nothing = True
    gw.turn("A", 1), gw.turn("A", 2)
    gw.state._last_turn_at -= 7200
    gw.turn("A", 3)
    assert gw.summaries == []
    # A save now is not left to a reading that is over.
    assert not gw.state.manual_remember_is_dup_of_pending("A-turn1", conversation="A")
    gw.turn("A", 4)
    hooks.on_session_finalize(gw.state, session_id="A")
    assert gw.summaries == [("A-turn1 / A-turn2 / A-turn3 / A-turn4", _sid("A"))]
    assert sorted(gw.read) == [f"A-turn{n}" for n in (1, 2, 3, 4)]


@pytest.mark.parametrize("away", ["model", "raises", "write"])
def test_an_earlier_part_without_its_summary_goes_back(gw, monkeypatch, away):
    """The model or the vault is away when the chat goes on after a silence."""
    for n in range(1, 5):
        gw.turn("A", n)
    gw.state._last_turn_at -= 7200
    with monkeypatch.context() as m:
        if away == "write":
            m.setattr(gw.state._client, "remember", AsyncMock(side_effect=ValueError("no")))
        elif away == "raises":
            m.setattr(hooks, "_finalize_one_conversation", MagicMock(side_effect=RuntimeError("no")))
        else:
            async def no_model(messages, *a, failures=None, **k):
                failures.append("model")

            m.setattr(lifecycle, "generate_crystal", no_model)
        gw.turn("A", 5)
    assert gw.summaries == []
    hooks.on_session_finalize(gw.state, session_id="A")
    assert gw.summaries == [(" / ".join(f"A-turn{n}" for n in range(1, 6)), _sid("A"))]
    assert sorted(gw.read) == [f"A-turn{n}" for n in range(1, 6)]


def _pauses(gw, monkeypatch, crystal, bursts: int, turns: int = 4) -> list:
    """*bursts* parts with a long pause after each; the summary step is *crystal*."""
    monkeypatch.setattr(lifecycle, "generate_crystal", crystal)
    n = 0
    for _ in range(bursts):
        for _ in range(turns):
            n += 1
            gw.turn("A", n)
        gw.state._last_turn_at -= 7200
    gw.turn("A", n + 1)
    return [text.split(" / ") for text, _ in gw.summaries]


def _part(*bursts: int) -> list:
    return [f"A-turn{n}" for b in bursts for n in range(4 * b - 3, 4 * b + 1)]


@pytest.mark.parametrize("word, summaries", [("refused", 9), ("model", 8)])
def test_one_text_that_never_gets_a_summary_does_not_stop_the_later_ones(gw, monkeypatch, word, summaries):
    """Ten pauses; the model never takes turn 2. Said to be away, the part goes back once."""
    async def crystal(messages, *a, failures=None, **k):
        if any(m["content"] == "A-turn2" for m in messages):
            failures.append(word)
            return None
        return await gw.crystal(messages)

    written = _pauses(gw, monkeypatch, crystal, 10)
    assert sum(written, []) == _part(*range(2, 11)) and len(written) == summaries
    assert len(gw.state.get_all_messages()) == 2


def test_a_part_goes_back_once_and_the_parts_after_it_too(gw, monkeypatch):
    """Away at the first two pauses: the second part still gets its summary."""
    tries: list = []

    async def crystal(messages, *a, failures=None, **k):
        tries.append(len(messages))
        if len(tries) <= 2:
            failures.append("model")
            return None
        return await gw.crystal(messages)

    assert _pauses(gw, monkeypatch, crystal, 3) == [_part(2, 3)]
    assert tries == [8, 16, 16]
    assert sorted(gw.read) == sorted(_part(1, 2, 3))


def test_a_part_that_fills_a_summary_does_not_go_back(gw, monkeypatch):
    """The turns after it would not be read by the joint summary."""
    away = [True]

    async def crystal(messages, *a, failures=None, **k):
        if away.pop() if away else False:
            failures.append("model")
            return None
        return await gw.crystal(messages)

    real = gw.turn
    gw.turn = lambda chat, n: real(chat, f"{n}" + ("x" * 3500 if n <= 4 else ""))
    assert _pauses(gw, monkeypatch, crystal, 2) == [_part(2)]


def _model_away(gw, monkeypatch, meanwhile) -> None:
    """Chat A goes on after a pause; *meanwhile* happens during the summary, which fails."""
    async def crystal(messages, *a, failures=None, **k):
        meanwhile()
        failures.append("model")

    for n in range(1, 5):
        gw.turn("A", n)
    gw.state._last_turn_at -= 7200
    with monkeypatch.context() as m:
        m.setattr(lifecycle, "generate_crystal", crystal)
        gw.turn("A", 5)


def test_a_part_of_a_chat_that_was_reset_waits_in_the_queue(gw, monkeypatch):
    _model_away(gw, monkeypatch, lambda: hooks.on_session_reset(gw.state, session_id="A"))
    assert gw.state.copy_of("A") is None
    assert [(b["session_id"], b["crystal"], len(b["messages"])) for b in _queued()] == [(_sid("A"), True, 8)]


def test_a_part_waits_when_the_owners_list_cannot_be_read_any_more(gw, monkeypatch):
    with monkeypatch.context() as m:
        _model_away(gw, m, lambda: monkeypatch.setattr(state_mod, "screen", lambda items: None))
    monkeypatch.setattr(state_mod, "screen", lambda items: list(items))
    assert len(gw.state.copy_of("A").get_all_messages()) == 10


def test_a_part_that_comes_back_unread_does_not_make_newer_turns_unread(gw):
    for n in range(1, 4):
        gw.turn("A", n)
    gw.turn("A", 4)  # not read yet
    part = gw.state.chat_copy().capture_live_conversation()
    gw.state.clear_messages()
    gw.state.reset_turn_counter()
    gw.turn("A", 5)
    gw.state.mark_messages_processed()
    gw.turn("A", 6)
    gw.state.carry_conversations({"A": part})
    chat = gw.state.copy_of("A")
    unread = [m["content"] for m in chat.get_unprocessed_messages() if m["role"] == "user"]
    assert unread == ["A-turn4", "A-turn6"] and len(chat.get_all_messages()) == 12


def test_an_earlier_part_with_nothing_to_summarise_does_not_come_back(gw, monkeypatch):
    for n in range(1, 5):
        gw.turn("A", n)
    gw.state._last_turn_at -= 7200
    monkeypatch.setattr(lifecycle, "generate_crystal", AsyncMock(return_value=None))
    gw.turn("A", 5)
    assert [m["content"] for m in gw.state.get_all_messages()] == ["A-turn5", "ok A 5"]


def test_a_turn_is_read_later_when_the_reading_could_not_start(gw, monkeypatch):
    gw.turn("A", 1), gw.turn("A", 2)
    with monkeypatch.context() as m:
        m.setattr(hooks, "_resolve_extraction_llm_config", MagicMock(side_effect=RuntimeError("boom")))
        with pytest.raises(RuntimeError):
            gw.turn("A", 3)
    gw.turn("A", 4), gw.turn("A", 5), gw.turn("A", 6)
    assert sorted(gw.read) == [f"A-turn{n}" for n in range(1, 7)]


def test_messages_that_cannot_be_kept_are_logged(gw, monkeypatch, caplog):
    gw.turn("A", 1)
    chat = gw.state.chat_copy(read=True)
    hooks.on_session_reset(gw.state, session_id="A")
    monkeypatch.setattr(hooks, "_enqueue_unprocessed", lambda *a, **k: None)
    hooks._hand_back(gw.state, chat)
    assert "2 message(s) of an ended chat could not be queued" in caplog.text and "A-turn1" not in caplog.text


def test_a_short_chat_that_speaks_during_the_end_of_a_session_is_one_conversation(gw):
    gw.turn("B", 1)
    for n in range(1, 5):
        gw.turn("A", n)
    gw.during(lambda: hooks.on_session_finalize(gw.state, session_id="A"), lambda: gw.turn("B", 2))
    hooks.on_session_reset(gw.state, session_id="A2", old_session_id="A", new_session_id="A2")  # /new in A
    gw.turn("B", 3), gw.turn("B", 4)
    hooks.on_session_finalize(gw.state, session_id="B")
    assert ("B-turn1 / B-turn2 / B-turn3 / B-turn4", _sid("B")) in gw.summaries
    assert sorted(t for t in gw.read if t[0] == "B") == [f"B-turn{n}" for n in (1, 2, 3, 4)]


def test_what_cannot_be_read_now_stays_in_its_own_chat(gw):
    gw.turn("A", 1), gw.turn("A", 2)
    gw.answers = lambda: False
    gw.during(lambda: gw.turn("A", 3), lambda: gw.turn("B", 1))
    gw.answers = lambda: True
    gw.turn("A", 4), gw.turn("A", 5), gw.turn("A", 6), gw.turn("B", 2), gw.turn("B", 3)
    assert sorted(gw.facts) == sorted(
        [(f"A-turn{n}", _sid("A")) for n in range(1, 7)] + [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3)]
    )


# --- the conversation id --------------------------------------------------


def test_a_new_chat_does_not_give_its_id_to_the_one_before(gw):
    hooks.on_session_start(gw.state, session_id="A")
    gw.turn("A", 1), gw.turn("A", 2)
    hooks.on_session_start(gw.state, session_id="B")
    gw.turn("B", 1), gw.turn("A", 3), gw.turn("B", 2), gw.turn("B", 3)
    assert sorted(gw.facts) == sorted(
        [(f"A-turn{n}", _sid("A")) for n in (1, 2, 3)] + [(f"B-turn{n}", _sid("B")) for n in (1, 2, 3)]
    )


def test_a_chat_that_goes_to_the_queue_keeps_its_id(gw):
    gw.turn("A", 1)
    gw.answers = lambda: False
    hooks.on_session_finalize(gw.state, session_id="A")
    assert [(b["session_id"], len(b["messages"])) for b in _queued()] == [(_sid("A"), 2)]


def test_the_queue_is_read_without_touching_the_live_chat(gw):
    gw.turn("A", 1)
    pending_drain.enqueue_messages(
        OWNER, [{"role": "user", "content": "Q-turn1"}], session_id="earlier", vault=QUEUE_VAULT)
    hooks.on_session_start(gw.state, session_id="Z")  # the background worker is off: read here
    gw.turn("A", 2), gw.turn("A", 3)
    assert gw.facts == [("Q-turn1", "earlier")] + [(f"A-turn{n}", _sid("A")) for n in (1, 2, 3)]
    assert _queued() == []


# --- tools and hooks of a chat that is not the live one -------------------


def _debrief(gw, chat):
    return json.loads(asyncio.run(tools.debrief({}, gw.state, session_id=chat)))


def test_the_summary_tool_takes_the_chat_that_asks(gw):
    for chat in "AB":
        for n in range(1, 5):
            gw.turn(chat, n)
    assert _debrief(gw, "A")["stored"] == 1
    assert gw.summaries == [("A-turn1 / A-turn2 / A-turn3 / A-turn4", _sid("A"))]


def test_the_summary_tool_says_when_the_chat_has_nothing_yet(gw):
    for n in range(1, 5):
        gw.turn("B", n)
    answer = _debrief(gw, "A")
    assert answer["stored"] == 0 and answer["skipped"] is True
    assert gw.summaries == []


def _provider(gw, chat):
    provider = TotalReclawMemoryProvider(gw.state)
    provider._memory_allowed = lambda: True
    provider.initialize(chat)
    return provider


def test_a_compaction_reads_its_own_chat(gw):
    provider = _provider(gw, "A")
    gw.turn("A", 1), gw.turn("B", 1)
    notes = provider.on_pre_compress([])
    assert "A-turn1" in notes and "B-turn1" not in notes
    assert gw.facts == [("A-turn1", _sid("A"))]


def test_a_compaction_that_cannot_read_gives_the_turns_back(gw):
    gw.turn("A", 1), gw.turn("A", 2)
    gw.answers = lambda: False
    assert _provider(gw, "A").on_pre_compress([]) == ""
    gw.answers = lambda: True
    gw.turn("A", 3)
    assert sorted(gw.read) == ["A-turn1", "A-turn2", "A-turn3"]


def test_a_compaction_during_a_reading_of_its_own_chat_that_fails(gw):
    provider = _provider(gw, "A")
    gw.turn("A", 1), gw.turn("A", 2)
    first = iter([False])
    gw.answers = lambda: next(first, True)
    gw.during(lambda: gw.turn("A", 3), lambda: (gw.turn("A", 4), provider.on_pre_compress([])))
    gw.turn("A", 5), gw.turn("A", 6)
    left = [(m["content"], b["session_id"]) for b in _queued() for m in b["messages"] if m["role"] == "user"]
    assert left == [(f"A-turn{n}", _sid("A")) for n in (1, 2, 3)]  # the reading that failed
    assert sorted(gw.facts) == [(f"A-turn{n}", _sid("A")) for n in (4, 5, 6)]


def test_a_chat_without_a_turn_is_not_the_live_chat(gw):
    hooks.ingest_turn(gw.state, "turn1", "ok")  # a turn without an id
    assert gw.state.copy_of("A") is None and gw.state.copy_of(None).get_all_messages()
    assert _provider(gw, "A").on_pre_compress([]) == "" and gw.read == []


def test_whether_reading_works_is_noted_per_chat(gw):
    for n in (1, 2, 3):
        gw.turn("A", n)
    gw.answers = lambda: False
    for n in (1, 2, 3):
        gw.turn("B", n)
    works = gw.state.extraction_works
    assert works("A") is True and works("B") is False
    assert works() is False and works("new") is False  # the last run of any chat


def test_a_save_is_left_to_the_reading_of_its_own_chat_only(gw):
    gw.turn("A", 1), gw.turn("B", 1)
    dup = gw.state.manual_remember_is_dup_of_pending
    assert dup("A-turn1", conversation="A") and dup("B-turn1", conversation="B")
    assert not dup("B-turn1", conversation="A") and not dup("B-turn1", conversation="unknown")


def test_a_save_is_noted_in_the_chat_that_asks(gw):
    gw.turn("A", 1), gw.turn("B", 1)  # B is the live chat
    chat = gw.state.copy_of
    gw.state.mark_left_to_extraction("A-turn1", conversation="A")
    gw.state.mark_left_to_extraction("B-turn1", conversation="A")  # A never said that
    gw.state.mark_left_to_extraction("B-turn1", conversation="unknown")
    assert chat("A").holds_explicit_save("A-turn1")
    assert not chat("B").holds_explicit_save("A-turn1") and not chat("B").holds_explicit_save("B-turn1")


def test_the_remember_tool_names_the_chat_that_asks(gw, monkeypatch):
    async def far(*a, **k):
        return False

    monkeypatch.setattr(tools, "_pinned_near", far)
    monkeypatch.setattr(tools, "_embed_for_remember", lambda *a, **k: None)
    gw.turn("A", 1), gw.turn("B", 1)
    gw.state._extraction_works = True
    out = json.loads(run_sync(tools.remember({"text": "A-turn1"}, gw.state, session_id="A")))
    assert out.get("suppressed"), out
    assert gw.state.copy_of("A").holds_explicit_save("A-turn1")
    assert not gw.state.copy_of("B").holds_explicit_save("A-turn1")


def test_a_save_noted_while_its_message_is_read_counts_for_that_reading(gw):
    gw.turn("A", 1)
    reading = gw.state.chat_copy(read=True)
    gw.state.mark_left_to_extraction("A-turn1", conversation="A")
    assert reading.holds_explicit_save("A-turn1")


def test_a_part_that_comes_back_keeps_its_saves(gw):
    gw.turn("A", 1)
    gw.state.mark_left_to_extraction("A-turn1", conversation="A")
    part = gw.state.take_all_chats()[0]
    gw.turn("A", 2)
    gw.state.carry_conversations({"A": part.capture_live_conversation()})
    assert gw.state.copy_of("A").holds_explicit_save("A-turn1")


def test_two_readings_keep_their_own_notes(gw):
    gw.turn("A", 1), gw.turn("B", 1)
    a, b = gw.state.copy_of("A"), gw.state.copy_of("B")
    for name in state_mod._RUN_FIELDS:
        setattr(a, name, "a"), setattr(b, name, "b")
        assert getattr(a, name) == "a"
    assert "_extraction_late_dropped" in state_mod._RUN_FIELDS


# --- many chats, random order ---------------------------------------------


@pytest.mark.parametrize("seed", range(25))
def test_random_order(gw, monkeypatch, tmp_path, seed):
    """Six chats at once, one in a group that the owner allows and one in a
    group that they block half-way. The model is slow and sometimes away, the
    check of the pinned memories is slow, chats go quiet and sessions end."""
    rnd = random.Random(seed)
    monkeypatch.setenv("TOTALRECLAW_CONFIG_DIR", str(tmp_path))
    monkeypatch.setenv("TOTALRECLAW_SESSION_IDLE_MINUTES", "60")
    monkeypatch.setenv(lifecycle.LIVE_LOCK_TIMEOUT_ENV, "0.01")
    allowed = {"telegram:1", "telegram:2"}
    monkeypatch.setattr(state_mod, "screen", lambda items: [
        m for m in items if set(m.get("groups") or ()) <= allowed])
    for mod in (lifecycle, hooks):
        monkeypatch.setattr(mod, "may_use", lambda groups: set(groups or ()) <= allowed)
    gw.pause = lambda: rnd.choice((0, 0, 0.002, 0.01))
    gw.answers = lambda: rnd.random() > 0.15

    def slow_pin_check(crystal, *a, **k):
        time.sleep(0.003)
        return crystal

    monkeypatch.setattr(lifecycle, "_drop_pin_conflicts", slow_pin_check)
    group = {"chat4": {"telegram:1": None}, "chat5": {"telegram:2": None}}
    chats = [f"chat{i}" for i in range(6)]
    said_blocked: set = set()
    errors: list = []

    def talk(chat):
        try:
            mine = random.Random(f"{seed}-{chat}")
            for n in range(1, 14):
                if chat == "chat5" and n == 7:
                    allowed.discard("telegram:2")
                if chat == "chat5" and n >= 7:
                    said_blocked.add(f"{chat}-turn{n}")
                gw.turn(chat, n, groups=group.get(chat))
                time.sleep(mine.choice((0, 0.001, 0.004)))
                if mine.random() < 0.08:
                    hooks.on_session_finalize(gw.state, session_id=chat)
                elif mine.random() < 0.15:
                    with getattr(gw.state, "_chat_lock", None) or contextlib.nullcontext():
                        for slot in gw.state._session_slots.values():
                            slot["_last_turn_at"] -= 7200
        except Exception as exc:  # noqa: BLE001 - shown by the assert below
            errors.append(exc)

    threads = [threading.Thread(target=talk, args=(c,)) for c in chats]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert not errors and not any(t.is_alive() for t in threads)
    gw.answers = lambda: True
    hooks.on_session_finalize(gw.state, session_id="chat0")

    queued = _queued()
    left = [(m["content"], b["session_id"]) for b in queued for m in b["messages"] if m["role"] == "user"]
    read, waiting = set(gw.facts), set(left)
    # Each turn is read once. A batch that waits for its summary only may hold
    # turns that were read: they are stored once, and summarised once.
    assert len(gw.facts) == len(read) and len(left) == len(waiting)
    summed = [p for text, _ in gw.summaries for p in text.split(" / ")]
    assert len(summed) == len(set(summed))
    assert not set(summed) & {m["content"] for b in queued if b.get("crystal") for m in b["messages"]}
    everything = {(f"{c}-turn{n}", _sid(c)) for c in chats[:5] for n in range(1, 14)}
    assert everything - read - waiting == set()  # nothing lost, nothing in another conversation
    assert {t for t, s in read | waiting if s not in {_sid(c) for c in chats}} == set()
    for text, session in gw.summaries:
        parts = text.split(" / ")
        assert {_sid(p.split("-")[0]) for p in parts} == {session}  # one chat only, under its own id
    everywhere = {t for t, _ in read} | {p for s, _ in gw.summaries for p in s.split(" / ")}
    assert not said_blocked & everywhere


def _two_chats_talk(gw, turns: int = 6) -> None:
    def talk(chat):
        for n in range(1, turns + 1):
            gw.turn(chat, n)
            time.sleep(0.01)

    threads = [threading.Thread(target=talk, args=(c,)) for c in "AB"]
    for t in threads:
        t.start()
    for t in threads:
        t.join(20)
    assert not any(t.is_alive() for t in threads)


BOTH_CHATS = sorted((f"{c}-turn{n}", _sid(c)) for c in "AB" for n in range(1, 7))


def test_two_chats_next_to_the_background_worker(gw):
    for i in range(4):
        pending_drain.enqueue_messages(
            OWNER, [{"role": "user", "content": f"Q{i}"}], session_id=f"earlier{i}", vault=QUEUE_VAULT)
    gw.pause = lambda: 0.02
    worker = drain_worker.DrainWorker(gap_s=0, pause_poll_s=0.01, active_window_s=0, requeue_sleep_s=0)
    drain = threading.Thread(target=worker.run_until_idle, args=(gw.state,))
    drain.start()
    _two_chats_talk(gw)
    drain.join(20)
    assert not drain.is_alive() and _queued() == []
    hooks.on_session_finalize(gw.state, session_id="A")
    assert sorted(gw.facts) == sorted(BOTH_CHATS + [(f"Q{i}", f"earlier{i}") for i in range(4)])


def test_two_chats_next_to_an_import(gw, monkeypatch):
    async def read_chunk(messages, timestamp, **kw):
        await asyncio.sleep(0.02)
        return [{"text": f"import: {messages[0]['content']}", "importance": 7, "type": "claim"}]

    monkeypatch.setattr(tools, "_make_extractor", lambda state: read_chunk)
    monkeypatch.setattr("totalreclaw.import_engine.INTER_CHUNK_DELAY", 0.0)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda *a, **k: [0.0] * 640)
    gw.pause = lambda: 0.02
    engine = import_tools._get_or_create_import_engine(gw.state, "chatgpt", None)
    chunks = [ConversationChunk(title=f"c{i}", timestamp="2026-01-15T10:00:00Z", messages=[
        {"role": "user", "text": f"old{i}"}, {"role": "assistant", "text": "ok"}]) for i in range(6)]
    parsed = AdapterParseResult(facts=[], chunks=chunks, total_messages=12, warnings=[], errors=[])
    work = threading.Thread(target=lambda: asyncio.run(engine._process_chunk_batch(parsed, 0, 6, 0)))
    work.start()
    _two_chats_talk(gw)
    work.join(20)
    assert not work.is_alive()
    hooks.on_session_finalize(gw.state, session_id="A")
    imported = sorted(t for t, _ in gw.facts if t.startswith("import"))
    assert imported == [f"import: old{i}" for i in range(6)]
    assert sorted(f for f in gw.facts if not f[0].startswith("import")) == BOTH_CHATS


def test_a_host_without_conversation_ids_has_one_conversation(gw):
    hooks.on_session_start(gw.state)
    session = gw.state.session_id
    for n in range(1, 6):
        hooks.ingest_turn(gw.state, f"turn{n}", "ok")
    assert _debrief(gw, None)["stored"] == 1
    hooks.on_session_finalize(gw.state)
    assert gw.state.session_id is None and gw.state.get_all_messages() == []
    hooks.on_session_reset(gw.state)
    hooks.on_session_start(gw.state)
    assert gw.state.session_id not in (None, session)
    assert sorted(gw.facts) == [(f"turn{n}", session) for n in range(1, 6)]
    assert {s for _, s in gw.summaries} == {session}


def test_a_copy_holds_the_messages_themselves(gw):
    gw.turn("A", 1)
    for copy in (gw.state.chat_copy(), gw.state.copy_of("A")):
        assert copy._messages is not gw.state._messages
        assert all(a is b for a, b in zip(copy._messages, gw.state._messages, strict=True))


def test_a_confirmation_needs_a_new_message_in_its_own_chat(gw, monkeypatch):
    monkeypatch.setattr(hooks, "recall_for_query", lambda *a, **k: "")
    store = pii.confirmations  # process-wide
    monkeypatch.setattr(store, "_said", {})
    said = [{"role": "user", "content": "hi", "timestamp": 1.0}]
    hooks.pre_llm_call(gw.state, session_id="new", user_message="hi", conversation_history=said)
    token = store.issue("payment_card", "text", "new")
    gw.turn("other", 1)
    assert store.redeem(token, "payment_card", "text", "new") == "same_turn"
    gw.turn("new", 1)
    assert store.redeem(token, "payment_card", "text", "new") == "same_turn"
    said.append({"role": "user", "content": "yes", "timestamp": 2.0})
    hooks.pre_llm_call(gw.state, session_id="new", user_message="yes", conversation_history=said)
    assert store.redeem(token, "payment_card", "text", "new") is None


@pytest.mark.parametrize("work", ["turn", "quiet chat", "end", "compaction", "summary tool"])
def test_the_lock_is_free_while_the_model_works(gw, work):
    for n in range(1, 5):
        gw.turn("A", n)
    gw.turn("B", 1), gw.turn("B", 2)
    if work == "quiet chat":
        gw.make_quiet("A")
    free: list = []

    def look():
        free.append(gw.state._chat_lock.acquire(timeout=0.2))
        gw.state._chat_lock.release()

    gw.during({
        "turn": lambda: gw.turn("B", 3),
        "quiet chat": lambda: gw.turn("B", 3),
        "end": lambda: hooks.on_session_finalize(gw.state, session_id="A"),
        "compaction": lambda: _provider(gw, "A").on_pre_compress([]),
        "summary tool": lambda: _debrief(gw, "A"),
    }[work], look)
    assert free == [True]
