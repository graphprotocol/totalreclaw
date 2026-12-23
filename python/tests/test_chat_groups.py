"""Memory works in direct chats. Groups need to be allowed by the owner.

The cases are shared with the other clients:
``tests/parity/fixtures/chat-groups-v1.json``.
"""
from __future__ import annotations

import json
import logging
import os
import stat
from pathlib import Path

import pytest

from totalreclaw import chat_groups as cg

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "tests/parity/fixtures/chat-groups-v1.json").read_text(encoding="utf-8")
)


@pytest.fixture(autouse=True)
def folder(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    return tmp_path


@pytest.mark.parametrize("case", FIXTURE["messages"], ids=lambda c: c["name"])
def test_messages(case):
    chat = cg.classify(case["platform"], case["chat_type"], case["chat_id"])
    assert (chat.kind, chat.group_id) == (case["kind"], case["group_id"])


@pytest.mark.parametrize("case", FIXTURE["chat_ids"], ids=lambda c: c["name"])
def test_chat_ids(case):
    assert cg.kind_of_id(case["platform"], case["chat_id"]) == case["kind"]


#: In the shared table as soon as the plugin has them too.
MORE_KEYS = [
    {"name": "direct key, group peer", "key": "agent:main:telegram:direct:-100", "kind": "group", "group_id": "telegram:-100"},
    {"name": "discord thread", "key": "agent:main:discord:channel:99:thread:77", "kind": "group", "group_id": "discord:99:thread:77"},
    {"name": "matrix thread", "key": "agent:main:matrix:channel:!r:s.org:thread:$e", "kind": "group", "group_id": "matrix:!r:s.org"},
    {"name": "not a session key", "key": "telegram:group:-100:x", "kind": None, "group_id": None},
]


@pytest.mark.parametrize("case", FIXTURE["session_keys"] + MORE_KEYS, ids=lambda c: c["name"])
def test_session_keys(case):
    chat = cg.chat_of_key(case["key"])
    assert ((chat.kind, chat.group_id) if chat else (None, None)) == (case["kind"], case["group_id"])


@pytest.mark.parametrize("case", FIXTURE["allowed"], ids=lambda c: c["name"])
def test_allowed(case, folder):
    if case["file"] is not None:
        (folder / "groups.json").write_text(case["file"], encoding="utf-8")
    assert cg.is_allowed(case["group_id"]) is case["allowed"]


def test_every_group_id_in_the_table_is_canonical():
    """The clients share one file, so they must write and compare one form."""
    ids = [c["group_id"] for k in ("messages", "session_keys") for c in FIXTURE[k] if c["group_id"]]
    assert ids and all(i == i.strip().lower() and ":" in i for i in ids)
    assert not [c["name"] for k in ("messages", "session_keys") for c in FIXTURE[k]
                if c["kind"] == "direct" and c["group_id"]]


def test_an_unreadable_file_allows_nothing_and_the_log_names_no_group(folder, caplog):
    (folder / "groups.json").mkdir()
    with caplog.at_level(logging.WARNING):
        assert cg.allowed_groups() == frozenset()
    assert "groups.json cannot be read" in caplog.text


def test_seen_groups(folder):
    cg.note_seen("telegram:-1", "Fam\nily\x00 [x](https://evil.example/a) **b** " + "x" * 200)
    [entry] = cg.seen_groups()
    assert entry["id"] == "telegram:-1"
    assert entry["name"].startswith("Fam ily x b xx") and len(entry["name"]) == 40
    assert set(entry) == {"id", "name", "first", "date", "n"}
    assert stat.S_IMODE(os.stat(folder / "groups-seen.json").st_mode) == 0o600
    assert not (folder / "groups.json").exists()


def test_a_seen_group_is_written_once_a_day_and_keeps_its_name(folder, monkeypatch):
    cg.note_seen("telegram:-1", "Family")
    monkeypatch.setattr(cg, "_write_json", lambda *a: pytest.fail("written again"))
    cg.note_seen("telegram:-1", "Family")
    cg.note_seen("telegram:-1", None)
    assert cg.seen_groups()[0]["name"] == "Family"


def test_a_full_list_takes_no_new_group(folder):
    """The groups the owner may be about to allow stay, with their numbers."""
    for n in range(1, 26):
        cg.note_seen(f"telegram:-{n}", str(n))
    assert [(e["n"], e["id"]) for e in cg.seen_groups()] == [(n, f"telegram:-{n}") for n in range(1, 21)]
    cg.note_seen("telegram:-1", "New name")
    assert cg.seen_groups()[0]["name"] == "New name"


def test_noting_a_group_never_fails_and_never_allows_it(folder):
    cg.note_seen(None)
    cg.note_seen("telegram:" + "1" * 400)
    assert cg.seen_groups() == []
    (folder / "groups-seen.json").mkdir()
    cg.note_seen("telegram:-1", "Family")
    assert cg.seen_groups() == []
    assert not cg.is_allowed("telegram:-1")


@pytest.mark.parametrize("text, n", [("broken", 1), ('{"seen": [{"id": "telegram:-9", "n": 12}, {"n": 3', 13), ('{"next": 5}', 6)])
def test_a_broken_list_is_put_aside(folder, text, n):
    """A number the owner saw never means another group."""
    (folder / "groups-seen.json").write_text(text)
    cg.note_seen("telegram:-1", "Family")
    assert [(e["id"], e["n"]) for e in cg.seen_groups()] == [("telegram:-1", n)]
    assert (folder / "groups-seen.json.broken").read_text() == text


# --- two programs, one folder -----------------------------------------------


def test_fields_of_other_clients_stay(folder):
    (folder / "groups-seen.json").write_text(json.dumps(
        {"seen": [{"id": "telegram:-1", "name": "A", "first": "2026-12-01", "date": "2026-12-01", "x": 1}],
         "next": 7, "other": "y"}))
    cg.note_seen("telegram:-1", "A")
    cg.note_seen("telegram:-2", "B")
    data = json.loads((folder / "groups-seen.json").read_text())
    assert data["other"] == "y" and data["next"] == 9
    assert (data["seen"][0]["n"], data["seen"][0]["x"], data["seen"][0]["first"]) == (7, 1, "2026-12-01")
    assert data["seen"][1]["n"] == 8


def test_the_lock_of_another_program_is_respected(folder, monkeypatch):
    monkeypatch.setattr(cg.time, "sleep", lambda s: None)
    lock = folder / "groups-seen.json.lock"
    lock.touch()
    cg.note_seen("telegram:-1", "Family")
    assert lock.exists() and cg.seen_groups() == []


def test_an_old_lock_was_left_by_a_crash(folder):
    lock = folder / "groups-seen.json.lock"
    lock.touch()
    os.utime(lock, (1, 1))
    cg.note_seen("telegram:-1", "Family")
    assert len(cg.seen_groups()) == 1
    assert sorted(p.name for p in folder.iterdir()) == ["groups-seen.json"]


# --- the owner's command ----------------------------------------------------


def _seen(*names):
    for n, name in enumerate(names, 1):
        cg.note_seen(f"telegram:-{n}", name)


def test_list_allow_block(folder):
    assert "I have not seen a group yet" in cg.owner_command()
    _seen("Family", "Work notes")
    cg.owner_command("allow 2")
    today = cg._today()
    assert cg.owner_command("").splitlines()[1:4] == [
        f"1. Family (Telegram): off. Id telegram:-1, first seen {today}.",
        f"2. Work notes (Telegram): on. Id telegram:-2, first seen {today}.",
        "Scheduled jobs: off."]
    assert json.loads((folder / "groups.json").read_text()) == {"allowed": ["telegram:-2"]}
    assert stat.S_IMODE(os.stat(folder / "groups.json").st_mode) == 0o600
    assert cg.owner_command("BLOCK 2").startswith("Work notes (Telegram): off.")
    assert cg.allowed_groups() == frozenset()


def test_allow_says_what_it_means():
    _seen("Family")
    assert cg.owner_command("allow 1") == (
        "Family (Telegram): on. Everybody in this group who can talk to me can now "
        "read, change and add to your memory.")


@pytest.mark.parametrize("args", ["allow", "allow 9", "allow all", "allow *", "block 9", "allow -1", "on 1", "allow 1 2", "remove", "remove 9", "remove jobs", "jobs"])
def test_anything_else_changes_nothing(folder, args):
    _seen("Family")
    cg.owner_command(args)
    assert not (folder / "groups.json").exists()


def test_a_group_can_be_named_by_its_id():
    cg.owner_command("allow Telegram:-100ABC")
    assert cg.is_allowed("telegram:-100abc")
    assert "telegram:-100abc: on." in cg.owner_command()
    cg.owner_command("block telegram:-100abc")
    assert not cg.allowed_groups()


def test_a_file_without_numbers_gets_them(folder):
    (folder / "groups-seen.json").write_text(json.dumps(
        {"seen": [{"id": "telegram:-1", "name": "A", "date": "2026-12-01"}, {"id": "slack:c1", "name": "B", "date": "x"}]}))
    assert [e["n"] for e in cg.seen_groups()] == [1, 2]


def test_an_unreadable_file_is_not_replaced(folder):
    (folder / "groups.json").write_text("broken")
    _seen("Family")
    assert cg.owner_command("allow 1").startswith("Nothing was changed")
    assert (folder / "groups.json").read_text() == "broken"


def test_a_number_is_never_used_again(folder):
    _seen("Family", "Work")
    cg.owner_command("allow 2")
    assert "no longer on the list" in cg.owner_command("remove 2")
    assert not cg.allowed_groups() and [e["n"] for e in cg.seen_groups()] == [1]
    cg.note_seen("telegram:-3", "Third")
    assert [(e["n"], e["id"]) for e in cg.seen_groups()] == [(1, "telegram:-1"), (3, "telegram:-3")]
    assert cg.owner_command("allow 2").startswith("There is no group with this number.")
    assert not cg.allowed_groups()


def test_remove_makes_room_in_a_full_list(folder):
    for n in range(1, 22):
        cg.note_seen(f"telegram:-{n}", str(n))
    assert "To make room: remove <number>." in cg.owner_command()
    cg.owner_command("remove 5")
    cg.note_seen("telegram:-21", "21")
    assert (cg.seen_groups()[-1]["n"], cg.seen_groups()[-1]["id"]) == (21, "telegram:-21")


def test_remove_still_blocks_when_the_list_is_locked(folder, monkeypatch):
    _seen("Family")
    cg.owner_command("allow 1")
    monkeypatch.setattr(cg.time, "sleep", lambda s: None)
    (folder / "groups-seen.json.lock").touch()
    assert "It is still on the list" in cg.owner_command("remove 1")
    assert not cg.allowed_groups() and len(cg.seen_groups()) == 1


def test_the_switch_for_jobs(folder):
    (folder / "groups.json").write_text(json.dumps({"allowed": ["slack:c1"], "other": 1}))
    assert cg.owner_command("allow jobs").startswith("Scheduled jobs: on.")
    assert cg.jobs_allowed() and "Scheduled jobs: on." in cg.owner_command()
    assert cg.owner_command("block jobs").startswith("Scheduled jobs: off.")
    assert json.loads((folder / "groups.json").read_text()) == {"allowed": ["slack:c1"], "other": 1, "jobs": False}


def test_other_settings_stay(folder):
    (folder / "groups.json").write_text(json.dumps({"allowed": ["slack:c1"], "jobs": True, "other": 1}))
    cg.owner_command("allow telegram:-1")
    cg.owner_command("block slack:c1")
    assert json.loads((folder / "groups.json").read_text()) == {"allowed": ["telegram:-1"], "jobs": True, "other": 1}


def test_the_command_waits_for_the_lock_of_another_program(folder, monkeypatch):
    monkeypatch.setattr(cg.time, "sleep", lambda s: None)
    lock = folder / "groups.json.lock"
    lock.touch()
    assert cg.owner_command("allow telegram:-1").startswith("Nothing was changed")
    assert lock.exists() and not cg.allowed_groups()
    os.utime(lock, (1, 1))  # left by a crash
    cg.owner_command("allow telegram:-1")
    assert cg.is_allowed("telegram:-1")


def test_a_broken_list_is_named_in_the_answer(folder):
    (folder / "groups-seen.json").write_text("broken")
    answer = cg.owner_command()
    assert "I cannot read the list of groups" in answer and "not seen a group" not in answer
    cg.note_seen("telegram:-1", "Family")
    assert "1. Family (Telegram): off." in cg.owner_command()


@pytest.fixture
def terminal(monkeypatch):
    """A person at a terminal, not the shell of an agent."""
    from totalreclaw.hermes import cli

    monkeypatch.setattr("sys.stdin", type("Tty", (), {"isatty": lambda self: True})())
    for name in (*cli._AGENT_RUNTIME_ENV_MARKERS, "HERMES_SESSION_KEY", "HERMES_SESSION_PLATFORM", "HERMES_KANBAN_TASK"):
        monkeypatch.delenv(name, raising=False)
    return monkeypatch


@pytest.mark.parametrize("name", ["HERMES_SESSION_KEY", "HERMES_SESSION_PLATFORM", "HERMES_KANBAN_TASK", "HERMES_AGENT_RUN", None])
def test_the_shell_of_an_agent_cannot_change_the_list(terminal, capsys, folder, name):
    from totalreclaw.cli import main

    _seen("Family")
    if name:
        terminal.setenv(name, "x")
    else:
        terminal.setattr("sys.stdin", type("Pipe", (), {"isatty": lambda self: False})())
    for args in (["allow", "1"], ["ALLOW", "jobs"], ["block", "1"], ["remove", "1"]):
        assert main(["groups", *args]) == 3
    assert "Only the owner can change this" in capsys.readouterr().err
    assert not (folder / "groups.json").exists() and len(cg.seen_groups()) == 1
    assert main(["groups", "list"]) == 0


def test_the_terminal_has_the_same_command(terminal, capsys):
    from totalreclaw.cli import main

    _seen("Family")
    assert main(["groups"]) == 0
    assert "1. Family (Telegram): off." in capsys.readouterr().out
    assert main(["groups", "allow", "1"]) == 0
    assert cg.is_allowed("telegram:-1")


def test_the_notice_comes_until_it_was_shown(folder):
    cg.notice_shown()  # nothing to mark
    assert cg.notice() is None
    (folder / "groups-seen.json").unlink()
    _seen("Family", "Work")
    for _ in range(2):
        assert cg.notice() == (
            "New: I no longer use memory in group chats. You use me in 2 groups. To allow one, send /totalreclaw-groups.")
    cg.notice_shown()
    assert cg.notice() is None
    cg.note_seen("telegram:-3", "Third")
    assert cg.notice() is None and len(cg.seen_groups()) == 3


def test_no_notice_when_every_group_is_allowed():
    _seen("Family")
    cg.owner_command("allow 1")
    assert cg.notice() is None
