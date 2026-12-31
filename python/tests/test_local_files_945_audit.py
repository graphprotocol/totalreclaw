"""Findings of the #965 security audit: claims, read errors, old writers,
locks, links, disk errors."""
from __future__ import annotations

import errno
import json
import logging
import multiprocessing
import os
import stat
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
import totalreclaw_core

from totalreclaw import local_files
from totalreclaw.agent import pending_drain as pd
from totalreclaw.agent import pending_store as ps
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.crypto import encrypt
from totalreclaw.forget_guard import ForgetLedger
from totalreclaw.local_files import LocalVault

EOA = "0x" + "ab" * 20
KEY = bytes(range(32))
VAULT = LocalVault(eoa=EOA, key=KEY)
SECRET = "my blood type is very rare"


@pytest.fixture
def state(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(home / ".totalreclaw"))
    pd.clear_memory_queue()
    yield home / ".totalreclaw"
    pd.clear_memory_queue()


def msgs(text=SECRET):
    return [{"role": "user", "content": text}]


def add(text=SECRET, **kwargs):
    assert pd.enqueue_messages(EOA, msgs(text), vault=VAULT, **kwargs)


def claim(**kwargs):
    return pd.claim_pending(EOA, vault=VAULT, **kwargs)


def records(state: Path) -> list[dict]:
    data = (state / f"pending-extract-{EOA}.sealed").read_bytes()
    plain = totalreclaw_core.open_local_file(KEY, "pending-extract", EOA, data)
    return [json.loads(line) for line in bytes(plain).splitlines()]


def ledger() -> ForgetLedger:
    return ForgetLedger.for_owner(EOA, KEY)


def store() -> PendingStoreQueue:
    return PendingStoreQueue.for_owner(EOA, KEY)


def aside(state: Path) -> list[Path]:
    return [p for p in state.iterdir() if ".unreadable-" in p.name]


# -- H1: claims ---------------------------------------------------------------


def test_a_claimed_batch_stays_in_the_file_until_it_is_discarded(state):
    add("one")
    add("two")
    (first,) = claim(limit=1)
    assert [r["messages"][0]["content"] for r in records(state)] == ["one", "two"]
    assert [b["messages"][0]["content"] for b in claim()] == ["two"]
    assert claim() == [] and not pd.has_pending(EOA, vault=VAULT)
    assert pd.discard_record(first["token"], vault=VAULT)
    assert [r["messages"][0]["content"] for r in records(state)] == ["two"]


def test_an_old_claim_is_void_and_a_long_batch_stays_claimed(state, monkeypatch):
    # The claim's age is read from a clock of this test, so that a busy machine
    # cannot make a claim look old.
    now = [time.time()]
    monkeypatch.setattr(pd, "time", SimpleNamespace(
        time=lambda: now[0], monotonic=time.monotonic,
        strftime=time.strftime, gmtime=time.gmtime))
    add()
    (batch,) = claim()
    monkeypatch.setattr(pd, "CLAIM_REFRESH_S", 0.01)
    with pd.holding(batch["token"], vault=VAULT):
        for _ in range(3):  # together far longer than a claim lasts
            now[0] += pd.CLAIM_TTL_S * 0.9
            give_up = time.monotonic() + 60
            while records(state)[0]["claim"] != now[0]:
                assert time.monotonic() < give_up, "the claim was not refreshed"
                time.sleep(0.01)
        assert claim() == []
    now[0] += pd.CLAIM_TTL_S + 1
    assert [b["messages"] for b in claim()] == [msgs()]


def test_release_puts_a_batch_back_where_it_was(state):
    add("one")
    add("two")
    (batch,) = claim(limit=1)
    assert pd.release_record(batch["token"], attempts=2, vault=VAULT)
    got = claim()
    assert [(b["messages"][0]["content"], b["attempts"]) for b in got] == [("one", 2), ("two", 0)]


def test_the_pending_store_keeps_taken_facts_until_finished(state, monkeypatch):
    store().add([{"text": "a"}, {"text": "b"}, {"text": "c"}], reason="write_quota")
    entries = store().take(2)
    assert store().count() == 3
    assert [e["fact"]["text"] for e in store().take(5)] == ["c"]
    entries[0]["attempts"] = 4
    store().put_back(entries[:1])
    store().finish(entries)
    left = {e["fact"]["text"]: e for e in store()._load()}
    assert set(left) == {"a", "c"} and left["a"]["attempts"] == 4 and "claim" not in left["a"]
    # A second release of the same entry adds nothing.
    store().put_back(entries[:1])
    assert store().count() == 2
    # "c" was never finished (its process was killed): it is taken again later.
    monkeypatch.setattr(ps, "CLAIM_TTL_S", 0.0)
    assert sorted(e["fact"]["text"] for e in store().take(5)) == ["a", "c"]


# -- H2: a read error moves nothing --------------------------------------------


def test_a_read_error_leaves_every_file_alone(state, monkeypatch):
    add()
    assert ledger().record("f1", SECRET)
    store().add([{"text": SECRET}], reason="write_quota")
    before = {p.name: p.read_bytes() for p in state.glob("*.sealed")}
    live = ledger()

    def no_descriptors(path, flags, mode=0o600):
        raise OSError(errno.EMFILE, "Too many open files")

    with monkeypatch.context() as m:
        m.setattr(local_files, "open_regular", no_descriptors)
        assert claim() == [] and live.entries() == [] and store().count() == 0
        assert live.record("f2", "another") is False
    assert {p.name: p.read_bytes() for p in state.glob("*.sealed")} == before
    assert aside(state) == []
    # read again, not cached empty; the forget that could not be written counts
    # and is written now
    assert [e["id"] for e in live.entries()] == ["f1", "f2"] and not live.unsaved
    assert store().count() == 1 and len(claim()) == 1


def test_one_failed_read_does_not_move_a_good_file(state, monkeypatch):
    assert ledger().record("f1", SECRET)
    real = local_files.read_regular
    failed = []

    def once(path):
        if path not in failed:
            failed.append(path)
            raise OSError(errno.EIO, "I/O error")
        return real(path)

    monkeypatch.setattr(local_files, "read_regular", once)
    live = ledger()
    assert [e["id"] for e in live.entries()] == ["f1"]  # read once more, without the lock
    assert aside(state) == []
    assert [e["id"] for e in live.entries()] == ["f1"]


# -- M1: an older version writes during the import -----------------------------


def old_queue_line(text):
    return json.dumps({"owner": EOA, "queued_at": "2026-12-01T00:00:00Z", "messages": msgs(text)}) + "\n"


def test_what_an_old_version_writes_during_the_import_is_kept(state, monkeypatch):
    state.mkdir(parents=True)
    queue = state / ".pending_extract.jsonl"
    old_ledger = state / f"forgotten-{EOA}.enc"
    entry = lambda i: encrypt(json.dumps({"v": 1, "entries": [{"id": i, "text": i, "at": 1}]}), KEY)
    queue.write_text(old_queue_line("first"))
    old_ledger.write_text(entry("f1"))
    real = local_files.SealedFile.write_verified

    def old_version_writes(self, plaintext):
        target, content = (queue, old_queue_line("second")) if "extract" in self.path.name else (old_ledger, entry("f2"))
        if not target.exists():
            target.write_text(content)
        real(self, plaintext)

    with monkeypatch.context() as m:
        m.setattr(local_files.SealedFile, "write_verified", old_version_writes)
        pd.has_pending(EOA, vault=VAULT)
        ledger().entries()
    assert queue.exists() and old_ledger.exists()
    assert sorted(b["messages"][0]["content"] for b in claim()) == ["first", "second"]
    assert sorted(e["id"] for e in ledger().entries()) == ["f1", "f2"]


def test_an_import_that_was_cut_short_is_finished(state):
    state.mkdir(parents=True)
    (state / ".pending_extract.jsonl.importing").write_text(old_queue_line("left over"))
    (state / ".pending_extract.jsonl").write_text(old_queue_line("newer"))
    (state / f"forgotten-{EOA}.enc.importing").write_text(
        encrypt(json.dumps({"v": 1, "entries": [{"id": "f1", "text": "x", "at": 1}]}), KEY))
    assert sorted(b["messages"][0]["content"] for b in claim()) == ["left over", "newer"]
    assert [e["id"] for e in ledger().entries()] == ["f1"]
    assert not list(state.glob("*.importing"))


def test_messages_without_text_are_skipped_not_the_batch(state):
    state.mkdir(parents=True)
    line = {"owner": EOA, "messages": [{"role": "assistant", "content": None}, *msgs()]}
    (state / ".pending_extract.jsonl").write_text(json.dumps(line) + "\n")
    assert [b["messages"] for b in claim()] == [msgs()]
    assert aside(state) == []


def test_bad_old_lines_are_kept_sealed(state):
    state.mkdir(parents=True)
    (state / ".pending_extract.jsonl").write_text("not json " + SECRET + "\n")
    pd.has_pending(EOA, vault=VAULT)
    (kept,) = aside(state)
    assert SECRET.encode() not in kept.read_bytes()
    plain = totalreclaw_core.open_local_file(KEY, "pending-extract", EOA, kept.read_bytes())
    assert bytes(plain) == ("not json " + SECRET + "\n").encode()


# -- M2: locks -----------------------------------------------------------------


def _hold(lock_path: str, ready, release) -> None:
    with local_files.file_lock(Path(lock_path)):
        ready.set()
        release.wait(30)


def test_a_busy_lock_blocks_the_file_and_never_the_chat(state, monkeypatch, caplog):
    add()
    assert ledger().record("f1", SECRET)
    store().add([{"text": SECRET}], reason="write_quota")
    ctx = multiprocessing.get_context("spawn")
    release = ctx.Event()
    holders = []
    for name in (".pending_extract.lock", f"forget-ledger-{EOA}.sealed.lock", f"pending-store-{EOA}.sealed.lock"):
        ready = ctx.Event()
        proc = ctx.Process(target=_hold, args=(str(state / name), ready, release))
        proc.start()
        holders.append(proc)
        assert ready.wait(60)
    monkeypatch.setattr(local_files, "LOCK_TIMEOUT_S", 0.2)
    try:
        started = time.monotonic()
        with caplog.at_level(logging.WARNING):
            add("while busy")  # kept in memory
            lg = ledger()
            assert lg.match(SECRET)["id"] == "f1" and lg.unreadable  # still known
            assert lg.record("f2", "another") is False
            assert store().add([{"text": "x"}], reason="write_quota") == 0
            assert store().take(1) == []
            assert [b["messages"] for b in claim()] == [msgs("while busy")]
        assert time.monotonic() - started < 10
        assert "busy" in caplog.text or "cannot lock" in caplog.text
    finally:
        release.set()
        for proc in holders:
            proc.join(30)
    assert [e["id"] for e in lg.entries()] == ["f1", "f2"]  # f2 from memory
    assert store().count() == 2


@pytest.mark.skipif(not hasattr(os, "fork"), reason="needs fork")
def test_a_forked_child_does_not_keep_the_lock(state, monkeypatch):
    import fcntl

    lock = state / "x.lock"
    with local_files.file_lock(lock):
        pid = os.fork()
        if pid == 0:  # pragma: no cover - child
            time.sleep(3)
            os._exit(0)
    try:
        with open(lock, "a") as fh:
            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    finally:
        os.kill(pid, 9)
        os.waitpid(pid, 0)


# -- L1, L2, L3, L5 ------------------------------------------------------------


def test_a_failed_disk_write_keeps_the_batch_and_backs_off(state, monkeypatch):
    add("on disk")
    calls = []

    def full(path, data):
        calls.append(path)
        raise OSError(errno.ENOSPC, "No space left")

    with monkeypatch.context() as m:
        m.setattr(local_files, "write_atomic", full)
        add("in memory")
        assert [b["messages"] for b in claim()] == [msgs("in memory")]
        assert claim() == []  # no second rewrite while backing off
    assert len(calls) == 2
    assert claim() == []
    pd._note_write(True)
    assert [b["messages"] for b in claim()] == [msgs("on disk")]


def test_links_are_never_followed(state, tmp_path):
    state.mkdir(parents=True)
    target = tmp_path / "elsewhere"
    target.mkdir(mode=0o755)
    for name in (f"forget-ledger-{EOA}.sealed", f"pending-store-{EOA}.enc"):
        (state / name).symlink_to(target)
    (state / f"pending-store-{EOA}.sealed.lock").symlink_to(tmp_path / "created")
    assert ledger().entries() == []
    assert ledger().record("f1", SECRET) is False
    assert store().count() == 0 and store().add([{"text": "x"}], reason="write_quota") == 0
    assert stat.S_IMODE(target.stat().st_mode) == 0o755
    assert not (tmp_path / "created").exists()
    assert (state / f"forget-ledger-{EOA}.sealed").is_symlink()


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="needs a FIFO")
def test_a_fifo_at_a_file_name_does_not_block(state):
    state.mkdir(parents=True)
    os.mkfifo(state / f"forget-ledger-{EOA}.sealed")
    out: list = []

    def read():
        lg = ledger()
        out.append((lg.entries(), lg.unreadable))

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    reader.join(10)
    assert not reader.is_alive(), "a read of a FIFO blocks"
    assert out == [([], True)]


def test_an_existing_folder_keeps_its_mode(state):
    state.mkdir(parents=True)
    state.chmod(0o770)
    add()
    assert stat.S_IMODE(state.stat().st_mode) == 0o770


def test_temp_files_of_killed_writes_are_removed(state):
    state.mkdir(parents=True)
    old = state / f"forget-ledger-{EOA}.sealed.abc.tmp"
    new = state / f"forget-ledger-{EOA}.sealed.def.tmp"
    plain = state / ".pending_extract.zz.tmp"
    for path in (old, new, plain):
        path.write_text(SECRET)
    for path in (old, plain):
        os.utime(path, (time.time() - 7200,) * 2)
    ledger().record("f1", "x")
    pd.has_pending(EOA, vault=VAULT)  # no queue file exists
    assert not old.exists() and new.exists() and not plain.exists()


def test_write_itself_refuses_a_file_of_a_newer_version(state):
    state.mkdir(parents=True)
    path = state / "x.sealed"
    path.write_bytes(b"\x89TRL\x02newer")
    with pytest.raises(OSError):
        local_files.SealedFile(path, KEY, "forget-ledger", EOA).write(b"data")
    assert path.read_bytes() == b"\x89TRL\x02newer"


# -- a put_back that is not stored must not let finish() remove the entries ----


@pytest.mark.parametrize("fault", ["busy_lock", "failed_write"])
def test_finish_keeps_entries_whose_put_back_was_not_stored(state, monkeypatch, fault):
    queue = store()
    assert queue.add([{"text": "a"}, {"text": "b"}], reason="not_sent") == 2
    taken = queue.take(2)
    with monkeypatch.context() as m:
        if fault == "busy_lock":

            def busy():
                raise local_files.LockBusy("busy")

            m.setattr(queue._file, "lock", busy)
        else:

            def full(path, data):
                raise OSError(errno.ENOSPC, "No space left on device")

            m.setattr(local_files, "write_atomic", full)
        assert queue.put_back(taken[1:]) is False
    queue.finish(taken)  # "a" was stored; "b" was to be released
    assert [e["fact"]["text"] for e in store()._load()] == ["b"]


# -- an old ledger entry whose "at" is not a number ----------------------------


@pytest.mark.parametrize("at", ["yesterday", None, [1], True])
def test_an_old_ledger_entry_with_another_at_is_imported(state, at):
    assert ledger().record("new", "a newer fact")
    state.joinpath(f"forgotten-{EOA}.enc").write_text(
        encrypt(json.dumps({"v": 1, "entries": [{"id": "old", "text": SECRET, "at": at}]}), KEY)
    )
    before = int(time.time())
    entries = {e["id"]: e for e in ledger().entries()}
    assert set(entries) == {"new", "old"}
    assert before <= entries["old"]["at"] <= int(time.time())


# -- record() holds the lock across its read and write -------------------------


def test_record_does_not_let_another_record_in_between(state, monkeypatch):
    first, second = ledger(), ledger()
    loaded, go = threading.Event(), threading.Event()
    real_save = first._save

    def paused_save():
        loaded.set()
        assert go.wait(10)
        return real_save()

    monkeypatch.setattr(first, "_save", paused_save)
    a = threading.Thread(target=first.record, args=("a", "fact a"))
    b = threading.Thread(target=second.record, args=("b", "fact b"))
    a.start()
    assert loaded.wait(10)
    b.start()
    b.join(0.5)
    waited = b.is_alive()
    go.set()
    a.join(10)
    b.join(10)
    assert waited, "record() did not wait for the lock"
    assert {e["id"] for e in ledger().entries()} == {"a", "b"}
