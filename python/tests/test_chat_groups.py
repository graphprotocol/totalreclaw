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
    cg.note_seen("telegram:-1", "Fam\nily\x00 " + "x" * 200)
    [entry] = cg.seen_groups()
    assert entry["id"] == "telegram:-1"
    assert entry["name"].startswith("Family x") and len(entry["name"]) == 80
    assert set(entry) == {"id", "name", "date"}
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
