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
