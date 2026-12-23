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
    assert "The list is full" in cg.owner_command()
    cg.owner_command("allow telegram:-25")
    assert cg.is_allowed("telegram:-25")


def test_noting_a_group_never_fails_and_never_allows_it(folder):
    cg.note_seen(None)
    cg.note_seen("telegram:" + "1" * 400)
    assert cg.seen_groups() == []
    (folder / "groups-seen.json").write_text("broken")
    cg.note_seen("telegram:-1", "Family")
    assert cg.seen_groups() == [] and cg.take_notice() is None
    assert (folder / "groups-seen.json").read_text() == "broken"
    assert not cg.is_allowed("telegram:-1")


# --- two programs, one folder -----------------------------------------------


def test_fields_of_other_clients_stay(folder):
    (folder / "groups.json").write_text(json.dumps({"allowed": ["slack:c1"], "jobs": True}))
    (folder / "groups-seen.json").write_text(json.dumps(
        {"seen": [{"id": "telegram:-1", "name": "A", "first": "2026-12-01", "date": "2026-12-01", "x": 1}],
         "next": 7, "other": "y"}))
    cg.note_seen("telegram:-1", "A")
    cg.note_seen("telegram:-2", "B")
    data = json.loads((folder / "groups-seen.json").read_text())
    assert data["other"] == "y" and data["next"] == 9
    assert (data["seen"][0]["n"], data["seen"][0]["x"], data["seen"][0]["first"]) == (7, 1, "2026-12-01")
    assert data["seen"][1]["n"] == 8
    cg.owner_command("allow 8")
    assert json.loads((folder / "groups.json").read_text()) == {"allowed": ["slack:c1", "telegram:-2"], "jobs": True}


def test_the_lock_of_another_program_is_respected(folder, monkeypatch):
    monkeypatch.setattr(cg.time, "sleep", lambda s: None)
    lock = folder / "groups.json.lock"
    lock.touch()
    assert cg.owner_command("allow telegram:-1").startswith("Nothing was changed")
    assert lock.exists() and not cg.allowed_groups()
    (folder / "groups-seen.json.lock").touch()
    cg.note_seen("telegram:-1", "Family")
    assert cg.seen_groups() == []


def test_an_old_lock_was_left_by_a_crash(folder):
    lock = folder / "groups.json.lock"
    lock.touch()
    os.utime(lock, (1, 1))
    cg.owner_command("allow telegram:-1")
    assert cg.is_allowed("telegram:-1")
    assert sorted(p.name for p in folder.iterdir()) == ["groups.json"]


# --- the owner's command ----------------------------------------------------


def _seen(*names):
    for n, name in enumerate(names, 1):
        cg.note_seen(f"telegram:-{n}", name)


def test_list_allow_block(folder):
    assert "I have not seen a group yet" in cg.owner_command()
    _seen("Family", "Work notes")
    cg.owner_command("allow 2")
    assert cg.owner_command("").splitlines()[1:3] == ["1. Family (Telegram): off.", "2. Work notes (Telegram): on."]
    assert json.loads((folder / "groups.json").read_text()) == {"allowed": ["telegram:-2"]}
    assert stat.S_IMODE(os.stat(folder / "groups.json").st_mode) == 0o600
    assert cg.owner_command("BLOCK 2").startswith("Work notes (Telegram): off.")
    assert cg.allowed_groups() == frozenset()


def test_allow_says_what_it_means():
    _seen("Family")
    assert cg.owner_command("allow 1") == (
        "Family (Telegram): on. Everybody in this group who can talk to me can now "
        "read, change and add to your memory.")


@pytest.mark.parametrize("args", ["allow", "allow 9", "allow all", "allow *", "block 9", "allow -1", "on 1", "allow 1 2"])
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


def test_the_terminal_has_the_same_command(capsys):
    from totalreclaw.cli import main

    _seen("Family")
    assert main(["groups"]) == 0
    assert "1. Family (Telegram): off." in capsys.readouterr().out
    assert main(["groups", "allow", "1"]) == 0
    assert cg.is_allowed("telegram:-1")


def test_the_notice_comes_once():
    assert cg.take_notice() is None
    _seen("Family", "Work")
    assert cg.take_notice() == (
        "New: I no longer use memory in group chats. You use me in 2 groups. To allow one, send /totalreclaw-groups.")
    assert cg.take_notice() is None
    cg.note_seen("telegram:-3", "Third")
    assert cg.take_notice() is None


def test_no_notice_when_every_group_is_allowed():
    _seen("Family")
    cg.owner_command("allow 1")
    assert cg.take_notice() is None
