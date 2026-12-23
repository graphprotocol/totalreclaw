"""Review findings on #965: unfinished imports, a ledger that was busy, claims
on a full disk, reads without the lock, batches held in memory."""
from __future__ import annotations

import contextlib
import errno
import json
import logging
import os
import time
from pathlib import Path

import pytest
import totalreclaw_core

from totalreclaw import local_files
from totalreclaw.agent import pending_drain as pd
from totalreclaw.crypto import encrypt
from totalreclaw.forget_guard import ForgetLedger

from .test_local_files_945_audit import (  # noqa: F401 - fixture
    EOA, KEY, SECRET, VAULT, add, aside, claim, ledger, msgs, records, state, store,
)

ACCOUNT = "0x" + "cd" * 20


def old_file(state: Path, name: str, entries: list) -> None:
    state.mkdir(parents=True, exist_ok=True)
    doc = json.dumps({"v": 1, "entries": entries})
    (state / f"{name}-{EOA}.enc").write_text(encrypt(doc, KEY))


def full(*args, **kwargs):
    raise OSError(errno.ENOSPC, "full")


@contextlib.contextmanager
def broken(monkeypatch, how: str):
    """An import that cannot be finished: its write or its removal fails."""
    with monkeypatch.context() as patch:
        if how == "write":
            patch.setattr(local_files.SealedFile, "write_verified", full)
        else:
            real = Path.unlink

            def unlink(self, *args, **kwargs):
                if self.name.endswith(".importing"):
                    full()
                return real(self, *args, **kwargs)

            patch.setattr(Path, "unlink", unlink)
        yield


@pytest.mark.parametrize("how", ["write", "unlink"])
def test_a_released_fact_stays_released_after_an_unfinished_import(state, monkeypatch, how):
    old_file(state, "forgotten", [{"id": "f1", "text": SECRET, "at": 1}])
    with broken(monkeypatch, how):
        led = ledger()
        assert [e["id"] for e in led.entries()] == ["f1"]
        assert led.release_ids(["f1"]) == 1
        assert ledger().entries() == []
    assert ledger().entries() == []
    assert ledger().entries() == []


@pytest.mark.parametrize("how", ["write", "unlink"])
def test_a_finished_fact_stays_finished_after_an_unfinished_import(state, monkeypatch, how):
    entry = {"queued_at": "2026-01-01T00:00:00Z", "attempts": 0, "fact": {"text": SECRET}}
    old_file(state, "pending-store", [entry])
    with broken(monkeypatch, how):
        queue = store()
        taken = queue.take(5)
        assert len(taken) == 1
        queue.finish(taken)
        assert store().count() == 0
    assert store().count() == 0
    assert store().count() == 0


def test_the_ledger_import_compares_payload_ids(state):
    fact = "0f8fad5b-d9cb-469f-a165-70867728950e"
    led = ledger()
    led.set_account(ACCOUNT)
    assert led.record(fact, SECRET)
    old_file(state, "forgotten", [{"id": f"{ACCOUNT}:{fact}", "text": SECRET, "at": 1}])
    assert [e["id"] for e in led.entries()] == [fact]


def test_a_ledger_that_was_busy_recovers_with_no_file_on_disk(state, monkeypatch):
    def busy(self):
        raise local_files.LockBusy("busy")

    led = ledger()
    with monkeypatch.context() as patch:
        patch.setattr(local_files.EntryFile, "lock", busy)
        patch.setattr(local_files.EntryFile, "stamp", lambda self: (1,))
        assert led.entries() == []
    assert led.record("f1", SECRET)


def test_reading_the_ledger_writes_what_is_only_in_memory(state, monkeypatch):
    led = ledger()
    with monkeypatch.context() as patch:
        patch.setattr(local_files, "write_atomic", full)
        assert not led.record("f1", SECRET)
    assert led.unsaved
    assert [e["id"] for e in led.entries()] == ["f1"]
    assert not led.unsaved


def test_a_full_disk_puts_no_claim_on_a_fact_held_in_memory(state, monkeypatch):
    queue = store()
    with monkeypatch.context() as patch:
        patch.setattr(local_files, "write_atomic", full)
        assert queue.add([{"text": "a"}], reason="write_quota") == 0
        assert queue.take(5) == []
    assert [e["fact"]["text"] for e in queue.take(5)] == ["a"]


def test_peek_changes_nothing(state):
    state.mkdir(parents=True)
    path = state / f"forget-ledger-{EOA}.sealed"
    path.write_bytes(b"\x89TRL\x01junk")
    temp = state / f"{path.name}.abc.tmp"
    temp.write_bytes(b"x")
    os.utime(temp, (time.time() - 7200,) * 2)
    assert ledger()._file.peek() == []
    assert path.exists() and temp.exists() and not aside(state)


def test_a_temp_file_that_cannot_be_removed_breaks_nothing(state, monkeypatch):
    add()
    temp = state / ".pending_extract.zz.tmp"
    temp.write_text("x")
    os.utime(temp, (time.time() - 7200,) * 2)
    real = Path.unlink

    def unlink(self, *args, **kwargs):
        if self.name == temp.name:
            raise PermissionError(errno.EACCES, "no")
        return real(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink)
    assert len(claim()) == 1 and temp.exists()


def test_a_file_the_core_cannot_read_is_warned_about_once(state, caplog):
    state.mkdir(parents=True)
    (state / f"pending-extract-{EOA}.sealed").write_bytes(b"\x89TRL\x09newer")
    caplog.set_level(logging.WARNING)
    for _ in range(3):
        assert not pd.has_pending(EOA, vault=VAULT)
    assert sum("cannot be read by" in r.getMessage() for r in caplog.records) == 1


def busy_queue(monkeypatch) -> None:
    @contextlib.contextmanager
    def busy(path):
        raise local_files.LockBusy("busy")
        yield

    with monkeypatch.context() as patch:
        patch.setattr(pd, "file_lock", busy)
        assert pd.enqueue_messages(EOA, msgs("one"), vault=VAULT) == "memory"


def texts(state: Path) -> list[str]:
    return [r["messages"][0]["content"] for r in records(state)]


def test_the_next_write_takes_the_batches_held_in_memory(state, monkeypatch):
    busy_queue(monkeypatch)
    add("two")
    assert texts(state) == ["one", "two"] and pd._MEMORY == []


def test_a_claim_writes_the_batches_held_in_memory(state, monkeypatch):
    busy_queue(monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(local_files, "write_atomic", full)
        pd.has_pending(EOA, vault=VAULT)
    assert len(pd._MEMORY) == 1 and "claim" not in pd._MEMORY[0]
    (batch,) = claim()
    assert texts(state) == ["one"] and pd._MEMORY == []
    assert pd.discard_record(batch["token"], vault=VAULT)


def test_a_ledger_without_an_old_path_keeps_its_file(state):
    path = state / "ledger.sealed"
    state.mkdir(parents=True)
    assert ForgetLedger(path, KEY, EOA).record("f1", SECRET)
    assert [e["id"] for e in ForgetLedger(path, KEY, EOA).entries()] == ["f1"]
    assert not aside(state)


def test_a_damaged_file_that_cannot_be_renamed_is_not_written_over(state, monkeypatch):
    state.mkdir(parents=True)
    path = state / f"forget-ledger-{EOA}.sealed"
    data = bytes(totalreclaw_core.seal_local_file(KEY, "forget-ledger", EOA, b"nonsense"))
    path.write_bytes(data)
    monkeypatch.setattr(local_files, "set_aside", lambda *a, **k: False)
    assert not ledger().record("f1", SECRET)
    assert path.read_bytes() == data


def test_an_import_keeps_the_queue_within_its_limit(state, monkeypatch):
    state.mkdir(parents=True)
    monkeypatch.setattr(pd, "MAX_RECORDS", 2)
    lines = [
        json.dumps({"owner": EOA, "queued_at": f"2026-01-0{i}T00:00:00Z", "messages": msgs(str(i))})
        for i in (1, 2, 3)
    ]
    (state / ".pending_extract.jsonl").write_text("".join(line + "\n" for line in lines))
    assert pd.has_pending(EOA, vault=VAULT)
    assert texts(state) == ["2", "3"]


def test_a_forget_made_during_a_read_is_seen_and_kept(state, monkeypatch):
    assert ledger().record("a", "ta")
    mine = ledger()
    real = local_files.EntryFile.load

    def load(self):
        out = real(self)
        monkeypatch.setattr(local_files.EntryFile, "load", real)
        assert ledger().record("b", "tb")
        return out

    monkeypatch.setattr(local_files.EntryFile, "load", load)
    mine.entries()
    assert sorted(e["id"] for e in mine.entries()) == ["a", "b"]
    assert mine.record("c", "tc")
    assert sorted(e["id"] for e in ledger().entries()) == ["a", "b", "c"]


def test_half_an_emoji_does_not_stop_the_ledger(state):
    old_file(state, "forgotten", [{"id": "f1", "text": "cut \ud83d", "at": 1}])
    led = ledger()
    assert led.record("f2", "also cut \ud83d")
    assert sorted(e["id"] for e in ledger().entries()) == ["f1", "f2"]
    assert led.match("something else") is None


def test_half_an_emoji_is_still_recognised_when_it_is_said_again(state):
    led = ForgetLedger.for_owner(OWNER, KEY)
    assert led.record("f1", "User likes cut \ud83d")
    assert led.match("User likes cut \ud83d")
