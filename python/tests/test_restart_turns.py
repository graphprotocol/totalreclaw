"""A gateway stops while nobody writes: the open turns of each chat are read at
the next start (#1167). Hermes also shuts a provider down for ``/new`` and for
an idle chat; a chat that goes on here is not read twice."""
from __future__ import annotations

from unittest.mock import MagicMock

import pytest

from totalreclaw.agent import pending_drain
from totalreclaw.hermes import drain_worker, hooks
from totalreclaw.hermes.memory_provider import TotalReclawMemoryProvider

from .test_two_chats import Gateway, _sid, gw, queue_vault  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")


def _drain(gw) -> None:  # noqa: F811
    drain_worker.DrainWorker(
        gap_s=0, pause_poll_s=0.01, active_window_s=0, requeue_sleep_s=0).run_until_idle(gw.state)


def _close_agent(gw, chat: str) -> None:  # noqa: F811
    provider = TotalReclawMemoryProvider(gw.state)
    provider._chat_id = chat
    provider.shutdown()


def _next_start(gw, monkeypatch) -> None:  # noqa: F811
    """What a new process has: the queue, and nothing of the chats."""
    client = gw.state._client
    gw.state = Gateway().state
    gw.state._client = client
    monkeypatch.setattr(pending_drain, "_FOR_NEXT_START", set())
    _drain(gw)


def _turns(chat: str, *numbers) -> list:
    return [(f"{chat}-turn{n}", _sid(chat)) for n in numbers]


def test_open_turns_are_read_at_the_next_start(gw, monkeypatch):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2), gw.turn("B", 1)
    gw.reading.clear()
    _close_agent(gw, "A"), _close_agent(gw, "B")
    assert not gw.reading.is_set()  # no model call
    _next_start(gw, monkeypatch)
    assert sorted(gw.facts) == _turns("A", 1, 2) + _turns("B", 1)


def test_a_chat_that_waits_for_its_summary_gets_it(gw, monkeypatch):  # noqa: F811
    for n in range(1, 5):
        gw.turn("A", n)
    _close_agent(gw, "A")
    assert gw.summaries == []
    _next_start(gw, monkeypatch)
    assert gw.summaries == [("A-turn1 / A-turn2 / A-turn3 / A-turn4", _sid("A"))]


def test_a_short_chat_that_was_read_leaves_nothing(gw):  # noqa: F811
    for n in (1, 2, 3):
        gw.turn("A", n)
    _close_agent(gw, "A"), _close_agent(gw, "unknown")
    assert hooks._kept(gw.state) == {}


def test_this_process_leaves_the_copy_alone(gw):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2)
    _close_agent(gw, "A")
    _drain(gw)
    assert gw.read == []


@pytest.mark.parametrize("then", ["goes on", "ends", "goes quiet", "reset", "closed twice"])
def test_a_chat_that_goes_on_or_ends_here_is_read_once(gw, monkeypatch, then):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2)
    _close_agent(gw, "A")
    if then == "goes on":
        gw.turn("A", 3)
    elif then == "ends":
        hooks.on_session_finalize(gw.state, session_id="A")  # Hermes closes the agent first at /new
        assert gw.summaries == [("A-turn1 / A-turn2", _sid("A"))]
    elif then == "goes quiet":
        gw.turn("B", 1)
        gw.make_quiet("A")
        gw.turn("B", 2)
    elif then == "reset":
        hooks.on_session_reset(gw.state, session_id="A")
    else:
        _close_agent(gw, "A")
    _next_start(gw, monkeypatch)
    wanted = {"goes on": (1, 2, 3), "reset": ()}.get(then, (1, 2))
    assert sorted(f for f in gw.facts if f[0].startswith("A")) == _turns("A", *wanted)
    assert len(gw.read) == len(set(gw.read))


def test_a_copy_that_cannot_be_kept_is_logged_and_the_stop_goes_on(gw, monkeypatch, caplog):  # noqa: F811
    gw.turn("A", 1)
    monkeypatch.setattr(hooks, "_enqueue_messages", MagicMock(side_effect=OSError("A-turn1")))
    _close_agent(gw, "A")
    assert "2 open message(s) could not be kept for a restart" in caplog.text
    monkeypatch.setattr(gw.state, "is_configured", MagicMock(side_effect=RuntimeError("boom")))
    _close_agent(gw, "A")


def test_turns_of_a_group_that_was_blocked_are_not_kept(gw, monkeypatch, tmp_path):  # noqa: F811
    import tests.test_two_chats as two

    allowed = {"telegram:1"}
    monkeypatch.setattr(two.state_mod, "screen", lambda items: [
        m for m in items if set(m.get("groups") or ()) <= allowed])
    for mod in (two.lifecycle, hooks):
        monkeypatch.setattr(mod, "may_use", lambda groups: set(groups or ()) <= allowed)
    gw.turn("A", 1, groups={"telegram:1": None})
    allowed.clear()
    _close_agent(gw, "A")
    allowed.add("telegram:1")
    _next_start(gw, monkeypatch)
    assert gw.facts == []
