"""A gateway stops while nobody writes: the open turns of each chat are read at
the next start (#1167). Hermes also shuts a provider down for ``/new`` and for
an idle chat; a chat that goes on here is not read twice."""
from __future__ import annotations

import subprocess
import sys
import time
from unittest.mock import MagicMock

import pytest

from totalreclaw.agent import pending_drain
from totalreclaw.hermes import drain_worker, hooks
from totalreclaw.hermes.memory_provider import TotalReclawMemoryProvider

from .conftest import QUEUE_VAULT
from .test_two_chats import OWNER, Gateway, _queued, _sid, gw, queue_vault  # noqa: F401

pytestmark = pytest.mark.usefixtures("queue_vault")


def _drain(gw) -> None:  # noqa: F811
    drain_worker.DrainWorker(
        gap_s=0, pause_poll_s=0.01, active_window_s=0, requeue_sleep_s=0).run_until_idle(gw.state)


@pytest.fixture(autouse=True)
def _own_writer_files():
    yield
    pending_drain._forget_writers()
    pending_drain._undiscarded.clear()


def _close_agent(gw, chat: str, allowed: bool = True) -> None:  # noqa: F811
    provider = TotalReclawMemoryProvider(gw.state)
    provider._memory_allowed = lambda: allowed
    provider._chat_id = chat
    provider.shutdown()


def _next_start(gw, monkeypatch) -> None:  # noqa: F811
    """What a new process has: the queue, and nothing of the chats."""
    client = gw.state._client
    gw.state = Gateway().state
    gw.state._client = client
    pending_drain._forget_writers()  # what the end of a process does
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
    pending_drain._forget_writers()
    assert _queued() == []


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


# --- another process ------------------------------------------------------

WRITER = """
import sys
from pathlib import Path
from totalreclaw.agent import pending_drain
from totalreclaw.local_files import LocalVault
where = pending_drain.enqueue_messages(
    sys.argv[1], [{"role": "user", "content": "open turn"}], path=Path(sys.argv[2]), copy=True,
    session_id="chat", vault=LocalVault(eoa=sys.argv[3], key=bytes.fromhex(sys.argv[4])))
print(where, flush=True)
if sys.argv[5] == "end":
    sys.exit()
sys.stdin.read()
"""


def _writer(path, then: str = "wait"):
    p = subprocess.Popen(
        [sys.executable, "-c", WRITER, OWNER, str(path), QUEUE_VAULT.eoa, QUEUE_VAULT.key.hex(), then],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    assert p.stdout.readline().strip() == "disk"
    return p


def _claimed(path) -> list:
    return [b["session_id"] for b in pending_drain.claim_pending([OWNER], path=path, vault=QUEUE_VAULT)]


@pytest.mark.parametrize("end", ["kill", "normal"])
def test_a_copy_belongs_to_its_writer_while_that_lives(tmp_path, end):
    path = tmp_path / "pending.jsonl"
    with _writer(path) as writer:
        assert not pending_drain.has_pending([OWNER], path=path, vault=QUEUE_VAULT)
        assert _claimed(path) == []
        assert pending_drain.drain_pending([OWNER], path=path, vault=QUEUE_VAULT) == []
        writer.kill() if end == "kill" else writer.stdin.close()
        writer.wait(10)
    assert pending_drain.has_pending([OWNER], path=path, vault=QUEUE_VAULT)
    assert _claimed(path) == ["chat"]


def test_a_forked_child_does_not_keep_the_copy(tmp_path):
    import os

    path = tmp_path / "pending.jsonl"
    pending_drain.enqueue_messages(
        OWNER, [{"role": "user", "content": "x"}], path=path, copy=True, session_id="chat", vault=QUEUE_VAULT)
    ready, child_ready = os.pipe()
    child = os.fork()
    if not child:
        os.write(child_ready, b"x")
        time.sleep(30)
        os._exit(0)
    try:
        os.read(ready, 1)
        pending_drain._forget_writers()
        assert _claimed(path) == ["chat"]
    finally:
        os.kill(child, 9)
        os.waitpid(child, 0)


def test_files_of_ended_writers_are_removed(tmp_path):
    path = tmp_path / "pending.jsonl"
    for _ in range(3):
        _writer(path, "end").wait(10)
    assert len(list(tmp_path.glob(".pending_extract.writer-*"))) == 1


# --- the queue ------------------------------------------------------------


def _fail_writes(monkeypatch):
    monkeypatch.setattr(pending_drain, "_save", MagicMock(side_effect=OSError("disk")))


def test_a_discard_that_failed_is_tried_again(gw, monkeypatch):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2)
    _close_agent(gw, "A")
    with monkeypatch.context() as m:
        _fail_writes(m)
        gw.turn("A", 3)
    gw.turn("B", 1)
    _close_agent(gw, "B")
    _next_start(gw, monkeypatch)
    assert sorted(gw.facts) == _turns("A", 1, 2, 3) + _turns("B", 1)


def _add(chat: str, copy: bool = False):
    return pending_drain.enqueue_messages(
        OWNER, [{"role": "user", "content": "x"}], session_id=chat, copy=copy, vault=QUEUE_VAULT)


def test_a_full_queue_drops_copies_before_batches(gw, monkeypatch):  # noqa: F811
    monkeypatch.setattr(pending_drain, "MAX_RECORDS", 3)
    monkeypatch.setattr(pending_drain, "_dropped", [])
    monkeypatch.setattr(pending_drain, "_told_dropped", False)
    _add("batch1"), _add("copy1", copy=True), _add("batch2"), _add("batch3")
    assert pending_drain.take_dropped_notice() is None
    assert _add("copy2", copy=True) is None  # it would cost a batch
    assert [b["session_id"] for b in _queued()] == ["batch1", "batch2", "batch3"]
    for n in range(4):
        _add(f"batch{n}")
    assert "full" in pending_drain.take_dropped_notice()


def test_a_copy_of_an_ended_process_counts_as_a_batch(gw, monkeypatch):  # noqa: F811
    monkeypatch.setattr(pending_drain, "MAX_RECORDS", 2)
    _add("batch1"), _add("copy1", copy=True)
    pending_drain._forget_writers()
    _add("batch2")
    assert [b["session_id"] for b in _queued()] == ["copy1", "batch2"]


def test_a_copy_is_not_kept_in_memory(gw, monkeypatch):  # noqa: F811
    _fail_writes(monkeypatch)
    assert _add("copy", copy=True) is None and pending_drain._MEMORY == []


# --- the chat -------------------------------------------------------------


def test_no_copy_where_memory_is_off(gw):  # noqa: F811
    gw.turn("A", 1)
    _close_agent(gw, "A", allowed=False)
    pending_drain._forget_writers()
    assert _queued() == []


def test_turns_wait_when_the_owners_list_cannot_be_read(gw, monkeypatch):  # noqa: F811
    import tests.test_two_chats as two

    gw.turn("A", 1)
    monkeypatch.setattr(two.state_mod, "screen", lambda items: None)
    _close_agent(gw, "A", allowed=False)
    pending_drain._forget_writers()
    assert [b["session_id"] for b in _queued()] == [_sid("A")]


def test_the_copy_stays_until_its_turns_are_read(gw, monkeypatch):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2)
    _close_agent(gw, "A")
    on_disk: list = []
    gw.during(lambda: gw.turn("A", 3), lambda: on_disk.append(dict(hooks._kept(gw.state))))
    assert list(on_disk[0]) == ["A"]
    assert hooks._kept(gw.state) == {}
    gw.turn("A", 4), gw.turn("A", 5)
    _close_agent(gw, "A")
    gw.answers = lambda: False
    gw.turn("A", 6)  # not read: the turns are in the chat again
    assert list(hooks._kept(gw.state)) == ["A"]


def test_a_chat_that_is_read_while_its_copy_is_written_leaves_none(gw, monkeypatch):  # noqa: F811
    gw.turn("A", 1), gw.turn("A", 2)
    real = hooks._enqueue_messages

    def slow(*args, **kw):
        out = real(*args, **kw)
        monkeypatch.setattr(hooks, "_enqueue_messages", real)
        gw.turn("A", 3)
        return out

    monkeypatch.setattr(hooks, "_enqueue_messages", slow)
    _close_agent(gw, "A")
    _next_start(gw, monkeypatch)
    assert sorted(gw.read) == ["A-turn1", "A-turn2", "A-turn3"]


def test_the_copy_names_the_home_of_the_turns(gw, monkeypatch, tmp_path):  # noqa: F811
    home = [tmp_path / "profile"]
    monkeypatch.setattr("totalreclaw.agent.llm_client._hermes_home", lambda: home[0])
    gw.turn("A", 1)
    home[0] = tmp_path / "default"
    _close_agent(gw, "A")
    pending_drain._forget_writers()
    assert _queued() == []
    home[0] = tmp_path / "profile"
    assert [b["session_id"] for b in _queued()] == [_sid("A")]


def test_a_chat_gets_the_summary_of_its_later_part_too(gw, monkeypatch):  # noqa: F811
    monkeypatch.delenv("TOTALRECLAW_FINALIZE_STAGE_ESTIMATE_SECONDS", raising=False)
    monkeypatch.setattr(hooks, "_deferred_crystals_done", set())
    for n in range(1, 5):
        gw.turn("A", n)
    _close_agent(gw, "A")
    _next_start(gw, monkeypatch)
    for n in range(5, 9):
        gw.turn("A", n)
    monkeypatch.setenv("TOTALRECLAW_FINALIZE_BUDGET_SECONDS", "1")
    hooks.on_session_finalize(gw.state, session_id="A")
    _drain(gw)
    assert [text for text, _ in gw.summaries] == [
        "A-turn1 / A-turn2 / A-turn3 / A-turn4", "A-turn5 / A-turn6 / A-turn7 / A-turn8"]


def test_unread_turns_of_a_chat_that_ends_are_queued_once(gw, monkeypatch):  # noqa: F811
    monkeypatch.setattr(hooks, "_start_drain_worker", lambda state: True)
    for n in range(1, 6):
        gw.turn("A", n)
    _close_agent(gw, "A")
    gw.answers = lambda: False
    hooks.on_session_finalize(gw.state, session_id="A")
    pending_drain._forget_writers()
    assert [b["session_id"] for b in _queued()] == [_sid("A")]
