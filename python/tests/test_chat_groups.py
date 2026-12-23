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
    cg.note_seen("telegram:-1", "Fam\nily\x00 " + "x" * 200)
    [entry] = cg.seen_groups()
    assert entry["id"] == "telegram:-1"
    assert entry["name"].startswith("Family x") and len(entry["name"]) == 80
    assert set(entry) == {"id", "name", "date", "n"}
    assert stat.S_IMODE(os.stat(folder / "groups-seen.json").st_mode) == 0o600
    assert not (folder / "groups.json").exists()


def test_a_seen_group_is_written_once_a_day_and_keeps_its_name(folder, monkeypatch):
    cg.note_seen("telegram:-1", "Family")
    monkeypatch.setattr(cg, "_write_json", lambda *a: pytest.fail("written again"))
    cg.note_seen("telegram:-1", "Family")
    cg.note_seen("telegram:-1", None)
    assert cg.seen_groups()[0]["name"] == "Family"


def test_at_most_twenty_seen_groups_the_newest_stay(folder):
    for n in range(25):
        cg.note_seen(f"telegram:-{n}", str(n))
    assert [e["id"] for e in cg.seen_groups()] == [f"telegram:-{n}" for n in range(5, 25)]


def test_noting_a_group_never_fails_and_never_allows_it(folder):
    (folder / "groups-seen.json").write_text("broken")
    cg.note_seen("telegram:-1", "Family")
    assert [e["id"] for e in cg.seen_groups()] == ["telegram:-1"]
    cg.note_seen(None)
    cg.note_seen("telegram:" + "1" * 400)
    assert len(cg.seen_groups()) == 1
    assert not cg.is_allowed("telegram:-1")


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


def test_a_number_always_means_the_same_group(folder, monkeypatch):
    """Groups that come later must not move under a number the owner has read."""
    monkeypatch.setattr(cg, "_today", lambda: "2026-12-01")
    _seen("Family", "Work")
    cg.owner_command("allow 1")
    monkeypatch.setattr(cg, "_today", lambda: "2026-12-02")
    for n in range(100, 125):
        cg.note_seen(f"telegram:-{n}", "x")
    entries = {e["n"]: e["id"] for e in cg.seen_groups()}
    assert len(entries) == 20
    assert entries[1] == "telegram:-1"  # allowed: stays on the list
    assert 2 not in entries
    assert "no group with this number" in cg.owner_command("allow 2")
    cg.note_seen("telegram:-2", "Work")
    assert next(e["n"] for e in cg.seen_groups() if e["id"] == "telegram:-2") == 28


def test_a_number_is_not_used_again(monkeypatch):
    monkeypatch.setattr(cg, "MAX_SEEN", 2)
    for day, gid in (("01", "telegram:-1"), ("01", "telegram:-2"), ("02", "telegram:-1"), ("03", "telegram:-3")):
        monkeypatch.setattr(cg, "_today", lambda day=day: f"2026-12-{day}")
        cg.note_seen(gid, "x")
    monkeypatch.setattr(cg, "_today", lambda: "2026-12-04")
    cg.note_seen("telegram:-1", "x")
    cg.note_seen("telegram:-4", "x")  # 3, the highest number, drops out
    monkeypatch.setattr(cg, "_today", lambda: "2026-12-05")
    cg.note_seen("telegram:-1", "x")
    cg.note_seen("telegram:-5", "x")  # and now 4
    assert [(e["n"], e["id"]) for e in cg.seen_groups()] == [(1, "telegram:-1"), (5, "telegram:-5")]


def test_a_new_group_stays_on_a_list_full_of_allowed_ones(folder, monkeypatch):
    monkeypatch.setattr(cg, "MAX_SEEN", 2)
    (folder / "groups.json").write_text(json.dumps({"allowed": ["telegram:-1", "telegram:-2"]}))
    _seen("A", "B", "C")
    assert [(e["n"], e["name"]) for e in cg.seen_groups()] == [(2, "B"), (3, "C")]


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
