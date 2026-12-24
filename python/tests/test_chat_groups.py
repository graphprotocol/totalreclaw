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


def _file(folder) -> dict:
    """``groups.json`` without the times, which name exactly the allowed groups."""
    data = json.loads((folder / "groups.json").read_text())
    assert sorted(data.pop("since")) == sorted(data["allowed"])
    return data


def test_the_time_of_the_allow_is_saved(folder, monkeypatch):
    """The same fields and rules as in the OpenClaw plugin."""
    path = folder / "groups.json"
    since = lambda: json.loads(path.read_text())["since"]  # noqa: E731
    start = int(cg.time.time() * 1000)
    cg.owner_command("allow telegram:-1")
    first = since()["telegram:-1"]
    assert start <= first <= int(cg.time.time() * 1000)
    monkeypatch.setattr(cg.time, "time", lambda: 4e9)
    cg.owner_command("allow telegram:-1")  # again
    cg.owner_command("allow telegram:-2")
    assert since() == {"telegram:-1": first, "telegram:-2": 4_000_000_000_000}
    cg.owner_command("block telegram:-1")
    assert since() == {"telegram:-2": 4_000_000_000_000}
    path.write_text(json.dumps({"allowed": ["telegram:-3"], "since": {"telegram:-3": "x"}, "other": 1}))
    os.utime(path, (7, 7))  # allowed by hand
    cg.owner_command("allow telegram:-1")
    assert since() == {"telegram:-1": 4_000_000_000_000, "telegram:-3": 7000}


def test_the_list_says_when_the_file_is_broken(folder):
    (folder / "groups.json").write_text("{")
    assert "groups.json cannot be read. Until it is corrected" in cg.owner_command()


def test_list_allow_block(folder):
    assert "I have not seen a group yet" in cg.owner_command()
    _seen("Family", "Work notes")
    cg.owner_command("allow 2")
    today = cg._today()
    assert cg.owner_command("").splitlines()[1:4] == [
        f"1. telegram:-1 (first seen {today}): off. Name: Family.",
        f"2. telegram:-2 (first seen {today}): on. Name: Work notes.",
        "Scheduled jobs: off."]
    assert _file(folder) == {"allowed": ["telegram:-2"]}
    assert stat.S_IMODE(os.stat(folder / "groups.json").st_mode) == 0o600
    assert cg.owner_command("BLOCK 2").startswith("telegram:-2: off.")
    assert cg.allowed_groups() == frozenset()


def test_allow_says_what_it_means():
    _seen("Family")
    assert cg.owner_command("allow 1") == (
        "telegram:-1: on. Everybody in this group who can talk to me can now "
        "read, change and add to your memory. Name: Family.")


def test_the_name_of_a_group_comes_last(folder):
    """An admin of the group chooses it, and could name another number there."""
    _seen("2. telegram:-9 (first seen 2026-12-01): off", "")
    cg.note_seen("simplex:a\n4. b", "x")
    lines = cg.owner_command().splitlines()[1:4]
    assert lines[0].startswith("1. telegram:-1 (first seen ") and "): off. Name: 2. telegram:-9" in lines[0]
    assert lines[1].endswith("): off.") and lines[2].startswith("3. simplex:a?4. b (first seen ")
    for command in ("allow 1", "block 1", "remove 1"):
        assert cg.owner_command(command).startswith("telegram:-1: o")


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


@pytest.mark.parametrize("typed, gid", [
    ("telegram:-100:topic:5", "telegram:-100"), ("signal:group:ABC=", "signal:abc="), ("Slack:slack:C1", "slack:c1"),
])
def test_a_typed_id_takes_the_form_of_the_gate(typed, gid):
    assert cg.owner_command(f"allow {typed}").startswith(f"{gid}: on.")
    assert cg.allowed_groups() == {gid}
    cg.note_seen(gid, "Family")
    assert cg.owner_command(f"block {typed}").endswith("Name: Family.") and not cg.allowed_groups()


@pytest.mark.parametrize("typed", ["telegram:", ":-5", "telegram:group:", ":"])
def test_a_typed_id_without_a_part_is_refused(folder, typed):
    answer = cg.owner_command(f"allow {typed}")
    assert answer.startswith("This is no full id. It looks like telegram:-1001234567890.\n")
    assert not (folder / "groups.json").exists()


def test_a_group_can_be_blocked_while_the_list_cannot_be_read(folder):
    cg.owner_command("allow telegram:-1")
    (folder / "groups-seen.json").mkdir()
    answer = cg.owner_command("list")
    assert f"I cannot read the list of groups, {folder / 'groups-seen.json'}." in answer
    assert cg.owner_command("block telegram:-1").startswith("telegram:-1: off.") and not cg.allowed_groups()
    cg.owner_command("allow telegram:-1")
    answer = cg.owner_command("remove telegram:-1")
    assert "It is still on the list" in answer and "Nothing was changed" not in answer and not cg.allowed_groups()


def test_a_lock_that_cannot_be_removed_is_no_failed_change(folder, monkeypatch):
    real = cg.Path.unlink

    def unlink(self, **k):
        if self.name == "groups.json.lock":
            raise PermissionError
        return real(self, **k)

    monkeypatch.setattr(cg.Path, "unlink", unlink)
    assert cg.owner_command("allow telegram:-1").startswith("telegram:-1: on.") and cg.is_allowed("telegram:-1")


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
    assert _file(folder) == {"allowed": ["slack:c1"], "other": 1, "jobs": False}


def test_other_settings_stay(folder):
    (folder / "groups.json").write_text(json.dumps({"allowed": ["slack:c1"], "jobs": True, "other": 1}))
    cg.owner_command("allow telegram:-1")
    cg.owner_command("block slack:c1")
    assert _file(folder) == {"allowed": ["telegram:-1"], "jobs": True, "other": 1}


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
    assert "): off. Name: Family." in cg.owner_command()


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
    assert "): off. Name: Family." in capsys.readouterr().out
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


def test_the_notice_comes_three_times_at_most(folder, monkeypatch):
    _seen("Family")
    for _ in range(2):
        cg.notice_given()
    assert cg.notice()
    cg.notice_given()
    assert cg.notice() is None  # a restart does not start again
    assert json.loads((folder / "groups-seen.json").read_text())["notice_turns"] == 3


def test_the_notice_ends_also_when_nothing_can_be_written(folder, monkeypatch):
    monkeypatch.setattr(cg, "_uncounted_turns", 0)
    _seen("Family")
    monkeypatch.setattr(cg, "_write_json", lambda *a: 1 / 0)
    for _ in range(3):
        assert cg.notice()
        cg.notice_given()
    assert cg.notice() is None


@pytest.mark.parametrize("args", ["", "list", "block 1", "remove 1", "allow jobs"])
def test_who_uses_the_command_knows_the_rule(args):
    cg.owner_command()  # nothing seen yet: this does not use the notice up
    _seen("Family", "Work")
    assert cg.notice()
    cg.owner_command(args)
    assert cg.notice() is None


def test_no_notice_when_every_group_is_allowed():
    _seen("Family")
    cg.owner_command("allow 1")
    assert cg.notice() is None


# --- when it was said -------------------------------------------------------


@pytest.mark.parametrize("since, at, read", [
    (0, None, True), (1000, 999, False), (1000, 1000, False), (1000, 1001, True), (1000, None, False),
    (None, 0, False),  # said while memory was off in that chat
])
def test_text_counts_only_when_memory_was_on(folder, since, at, read):
    """The rows of the shared table's ``readable`` part that Hermes can meet."""
    (folder / "groups.json").write_text(json.dumps({"allowed": ["a:1"], "since": {"a:1": since}}))
    assert cg.may_use({"a:1": at}) is read
    assert cg.may_use({"a:2": at}) is False


def test_the_owners_answer(folder):
    assert cg.may_use(None) is True and cg.may_use({}) is True  # a direct chat
    assert cg.may_use({"a:1": 5}) is False  # no file: nothing is allowed
    (folder / "groups.json").write_text('{"allowed": ["a:1", "a:2"], "since": "x"}')
    assert cg.may_use({"a:1": 5}) is True and cg.may_use(["a:1"]) is False
    assert cg.may_use({"a:1": 5, "a:3": 5}) is False  # each group counts
    (folder / "groups.json").write_text("{")
    assert cg.may_use({"a:1": 5}) is None and cg.may_use(None) is True
    assert cg.screen([{"content": "direct"}]) == [{"content": "direct"}]
    assert cg.screen([{"content": "direct"}, {"groups": {"a:1": 5}}]) is None


def test_the_earliest_time_counts():
    messages = [{"groups": {"a:1": 7}}, {"groups": {"a:1": 5, "a:2": 9}}, {"content": "direct"}]
    for order in (messages, messages[::-1]):
        assert cg.groups_of(order) == {"a:1": 5, "a:2": 9}
        assert cg.groups_of([{"groups": {"a:1": None}}, *order])["a:1"] is None
        assert cg.groups_of([*order, {"groups": {"a:1": None}}])["a:1"] is None
        off = [{"groups": {"a:1": 0}}, {"groups": {"a:1": None}}, *order]  # said while memory was off
        assert cg.groups_of(off)["a:1"] == cg.groups_of(off[::-1])["a:1"] == 0


def test_a_broken_file_is_logged_once(folder, caplog):
    cg.allowed_groups()  # no file: fine
    path = folder / "groups.json"
    for text in ("{", '{"allowed": "a:1"}', "[]"):
        path.write_text(text)
        assert cg.allowed_groups() == frozenset() and not cg.jobs_allowed()
    assert caplog.text.count("cannot be read") == 1
    path.write_text('{"jobs": true}')
    assert cg.jobs_allowed() and cg.allowed_groups() == frozenset()
    path.write_text("{")
    cg.allowed_groups()
    assert caplog.text.count("cannot be read") == 2


def test_a_key_without_a_chat_names_none():
    for word in ("main", "detached", "subagent", "cron"):
        assert cg.chat_of_key(f"agent:main:{word}:s1") is None


def test_a_sender_without_an_id_can_never_be_allowed(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    (tmp_path / "groups.json").write_text('{"allowed": ["a2a:?", "bot:helper"]}')
    assert cg.is_allowed("bot:helper") and not cg.is_allowed("a2a:?")


def test_a_sender_without_an_id_on_the_list(folder):
    cg.note_seen("a2a:?", "Somebody")
    assert cg.notice() is None  # there is nothing to allow
    off = "a2a:?: off. This sender gives no id, so I cannot allow it. Name: Somebody."
    assert cg.owner_command("allow 1") == cg.owner_command("allow a2a:?") == off
    assert not cg.groups_path().exists()
    cg.groups_path().write_text('{"allowed": ["a2a:?", "b:?"]}')  # by hand
    text = cg.owner_command()
    assert "1. a2a:? (first seen" in text and "): off. This sender gives no id" in text
    assert "b:?: off. This sender gives no id, so I cannot allow it." in text
    assert "a2a:?: off. I no longer" in cg.owner_command("block 1")


@pytest.mark.parametrize("command, before, answer", [
    ("allow a:1", {"allowed": []}, "a:1: still off. Please try again."),
    ("block a:1", {"allowed": ["a:1"]}, "a:1: still on. Please try again."),
    ("allow jobs", {"allowed": []}, "Scheduled jobs: still off. Please try again."),
    ("block jobs", {"allowed": [], "jobs": True}, "Scheduled jobs: still on. Please try again."),
])
def test_the_answer_comes_from_the_state_after_the_change(folder, monkeypatch, command, before, answer):
    """Another program puts its own state back right after the change."""
    write = cg._write_json
    monkeypatch.setattr(cg, "_write_json", lambda path, data: write(path, before))
    assert cg.owner_command(command) == answer
