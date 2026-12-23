"""Sealed local state files (#945): the pending-extraction queue, the forget
ledger and the pending store. All state is under a temporary HOME.
"""
from __future__ import annotations

import json
import logging
import multiprocessing
import os
import time
import stat
import subprocess
import sys
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
import totalreclaw_core

from totalreclaw import local_files
from totalreclaw.agent import pending_drain as pd
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.crypto import encrypt
from totalreclaw.forget_guard import ForgetLedger
from totalreclaw.local_files import LocalVault

EOA = "0x" + "11" * 20
OTHER_EOA = "0x" + "22" * 20
SA = "0x" + "33" * 20
KEY = bytes(range(32))
VAULT = LocalVault(eoa=EOA, key=KEY)
SECRET = "my locker combination is under the blue mat"


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("TOTALRECLAW_STATE_DIR", raising=False)
    assert Path.home() == tmp_path
    pd.clear_memory_queue()
    yield tmp_path
    pd.clear_memory_queue()


def state_dir(home: Path) -> Path:
    return home / ".totalreclaw"


def msgs(text: str = SECRET) -> list[dict]:
    return [{"role": "user", "content": text}]


def files(home: Path) -> list[Path]:
    return sorted(p for p in home.rglob("*") if p.is_file())


def assert_no_text_on_disk(home: Path, *texts: str) -> None:
    for path in files(home):
        data = path.read_bytes()
        for text in texts or (SECRET,):
            assert text.encode() not in data, f"conversation text in {path.name}"


def mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def legacy_queue(home: Path, *records) -> Path:
    path = state_dir(home) / ".pending_extract.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(
        (r if isinstance(r, str) else json.dumps(r)) + "\n" for r in records
    ))
    return path


def record(owner: str, text: str, at: str = "2026-12-01T00:00:00Z") -> dict:
    return {"owner": owner, "queued_at": at, "session_id": "s", "messages": msgs(text)}


def sealed_queue(home: Path) -> Path:
    return state_dir(home) / f"pending-extract-{EOA}.sealed"


def texts(batches) -> list[str]:
    return [b[0]["content"] for b in batches]


# -- pending-extract queue ---------------------------------------------------


def test_queue_is_sealed_private_and_round_trips(home):
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) == "disk"
    path = sealed_queue(home)
    assert path.read_bytes().startswith(b"\x89TRL\x01")
    assert mode(path) == 0o600 and mode(path.parent) == 0o700
    assert_no_text_on_disk(home)
    assert not (state_dir(home) / ".pending_extract.jsonl").exists()
    assert pd.has_pending(EOA, vault=VAULT) and pd.count_pending(EOA, vault=VAULT) == 1
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]
    assert not path.exists()
    assert_no_text_on_disk(home)


def test_no_vault_keeps_the_batch_in_memory_only(home):
    assert pd.enqueue_messages(EOA, msgs(), token="t") == "memory"
    assert not pd.is_durable(None)
    assert files(home) == []
    assert pd.count_pending(EOA) == 1
    assert texts(pd.drain_pending(EOA)) == [SECRET]
    assert pd.drain_pending(EOA) == []
    pd.enqueue_messages(EOA, msgs(), token="t")
    assert pd.discard_record("t") is True and not pd.has_pending(EOA)


def test_core_without_the_functions_writes_no_queue(home, monkeypatch):
    monkeypatch.setattr(local_files, "_core", lambda: None)
    assert not pd.is_durable(VAULT)
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) == "memory"
    assert files(home) == []
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]


def test_core_without_the_functions_leaves_the_old_queue_alone(home, monkeypatch):
    path = legacy_queue(home, record(EOA, SECRET))
    before = path.read_bytes()
    monkeypatch.setattr(local_files, "_core", lambda: None)
    pd.enqueue_messages(EOA, msgs("newer"), vault=VAULT)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["newer"]
    assert path.read_bytes() == before


@pytest.mark.parametrize("tamper", ["flip", "other_owner", "other_role", "truncate"])
def test_tampered_or_swapped_queue_is_kept_aside_not_read(home, tamper, caplog):
    pd.enqueue_messages(EOA, msgs(), vault=VAULT)
    path = sealed_queue(home)
    data = path.read_bytes()
    plaintext = totalreclaw_core.open_local_file(KEY, "pending-extract", EOA, data)
    if tamper == "flip":
        data = data[:-1] + bytes([data[-1] ^ 1])
    elif tamper == "truncate":
        data = data[:20]
    elif tamper == "other_owner":
        data = totalreclaw_core.seal_local_file(KEY, "pending-extract", OTHER_EOA, plaintext)
    else:
        data = totalreclaw_core.seal_local_file(KEY, "pending-store", EOA, plaintext)
    path.write_bytes(data)
    with caplog.at_level(logging.WARNING):
        assert pd.drain_pending(EOA, vault=VAULT) == []
    (aside,) = state_dir(home).glob(path.name + ".unreadable-*")
    assert aside.read_bytes() == data and mode(aside) == 0o600
    assert SECRET not in caplog.text
    # The queue works again afterwards.
    pd.enqueue_messages(EOA, msgs("after"), vault=VAULT)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["after"]


def test_queue_from_a_newer_format_is_not_touched(home):
    path = sealed_queue(home)
    path.parent.mkdir(parents=True)
    path.write_bytes(b"\x89TRL\x02something newer")
    assert not pd.is_durable(VAULT)
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) == "memory"
    assert path.read_bytes() == b"\x89TRL\x02something newer"
    assert_no_text_on_disk(home)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]  # held in memory


def test_migrates_the_plaintext_queue_once(home):
    legacy = legacy_queue(
        home, record(EOA, "first " + SECRET), record(SA, "second " + SECRET, "2026-12-02T00:00:00Z"),
    )
    stale = state_dir(home) / ".pending_extract.abc.tmp"
    stale.write_text(json.dumps(record(EOA, "first " + SECRET)))
    os.utime(stale, (time.time() - 7200,) * 2)
    assert pd.count_pending([EOA, SA], vault=VAULT) == 2
    assert not legacy.exists() and not stale.exists()
    assert_no_text_on_disk(home)
    assert texts(pd.drain_pending([EOA, SA], vault=VAULT)) == [
        "first " + SECRET, "second " + SECRET,
    ]
    assert pd.drain_pending([EOA, SA], vault=VAULT) == []


def test_migration_leaves_another_accounts_records(home):
    legacy = legacy_queue(home, record(EOA, "mine"), record(OTHER_EOA, "theirs"))
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["mine"]
    assert "theirs" in legacy.read_text() and "mine" not in legacy.read_text()
    assert mode(legacy) == 0o600
    other = LocalVault(eoa=OTHER_EOA, key=bytes(32))
    assert texts(pd.drain_pending(OTHER_EOA, vault=other)) == ["theirs"]
    assert not legacy.exists()


def staged(path: Path) -> Path:
    return path.with_name(path.name + ".importing")


def kept_text(path: Path) -> str:
    """A sealed aside copy of bad old-queue lines."""
    return bytes(totalreclaw_core.open_local_file(KEY, "pending-extract", EOA, path.read_bytes())).decode()


def test_migration_keeps_unreadable_lines_aside(home, caplog):
    legacy = legacy_queue(home, record(EOA, "good"), '{"owner": "cut off ' + SECRET)
    with caplog.at_level(logging.DEBUG):
        assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["good"]
    assert not legacy.exists()
    (aside,) = state_dir(home).glob(".pending_extract.jsonl.unreadable-*")
    assert SECRET in kept_text(aside) and mode(aside) == 0o600
    assert "good" not in kept_text(aside)
    assert SECRET.encode() not in aside.read_bytes() and SECRET not in caplog.text


def test_an_old_queue_that_cannot_be_read_is_left_alone(home, monkeypatch, caplog):
    legacy = legacy_queue(home, record(EOA, SECRET))
    before = legacy.read_bytes()

    def boom(path):
        raise PermissionError("no")

    with monkeypatch.context() as m:
        m.setattr(pd, "read_regular", boom)
        with caplog.at_level(logging.WARNING):
            assert pd.drain_pending(EOA, vault=VAULT) == []
    assert legacy.read_bytes() == before and SECRET not in caplog.text
    assert not list(state_dir(home).glob("*.unreadable-*"))
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]


@pytest.mark.parametrize("crash_at", ["before_new_file", "before_old_removed"])
def test_migration_crash_loses_nothing(home, monkeypatch, crash_at):
    legacy = legacy_queue(home, record(EOA, "one " + SECRET), record(EOA, "two " + SECRET))

    class Crash(BaseException):
        pass

    if crash_at == "before_new_file":
        def crash(*_a, **_kw):
            raise Crash()
        monkeypatch.setattr(os, "replace", crash)
    else:
        real = Path.unlink

        def crash(self, *a, **kw):
            if self == staged(legacy):
                raise Crash()
            return real(self, *a, **kw)
        monkeypatch.setattr(Path, "unlink", crash)
    with pytest.raises(Crash):
        pd.drain_pending(EOA, vault=VAULT)
    monkeypatch.undo()
    monkeypatch.setenv("HOME", str(home))
    assert (legacy if crash_at == "before_new_file" else staged(legacy)).exists()
    assert sealed_queue(home).exists() == (crash_at == "before_old_removed")

    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["one " + SECRET, "two " + SECRET]
    assert not legacy.exists()
    assert_no_text_on_disk(home)


def test_an_old_queue_written_again_is_imported_again(home, caplog):
    pd.enqueue_messages(EOA, msgs("sealed"), vault=VAULT)
    legacy = legacy_queue(home, record(EOA, "from the old client " + SECRET, "2099-01-01T00:00:00Z"))
    with caplog.at_level(logging.WARNING):
        assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["sealed", "from the old client " + SECRET]
    assert not legacy.exists()
    assert "imported 1 of 1" in caplog.text and SECRET not in caplog.text


@pytest.mark.parametrize("bad", [
    {"owner": EOA, "messages": "text"},
    {"owner": EOA, "messages": [{"role": "user", "content": 5}]},
    {"owner": EOA, "messages": [{"content": "no role"}]},
    {"owner": EOA},
    {"messages": [{"role": "user", "content": "no owner"}]},
])
def test_old_records_with_another_shape_are_not_imported(home, bad):
    legacy_queue(home, bad, record(EOA, "good"))
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["good"]
    (aside,) = state_dir(home).glob(".pending_extract.jsonl.unreadable-*")
    assert json.loads(kept_text(aside)) == bad


def test_old_queue_stays_until_the_new_file_reads_back(home, monkeypatch):
    legacy = legacy_queue(home, record(EOA, SECRET))

    def garbled(path, data):
        path.write_bytes(data[:-1])

    monkeypatch.setattr(local_files, "write_atomic", garbled)
    assert pd.drain_pending(EOA, vault=VAULT) == []
    assert staged(legacy).exists()


def test_batches_queued_while_the_interpreter_shuts_down_are_sealed(home):
    script = (
        "import atexit\n"
        "from totalreclaw.agent import pending_drain as pd\n"
        "from totalreclaw.local_files import LocalVault\n"
        f"vault = LocalVault(eoa={EOA!r}, key=bytes(range(32)))\n"
        f"atexit.register(lambda: pd.enqueue_messages({EOA!r}, "
        f"[{{'role': 'user', 'content': {SECRET!r}}}], vault=vault))\n"
    )
    subprocess.run([sys.executable, "-c", script], check=True, timeout=60)
    assert sealed_queue(home).exists()
    assert_no_text_on_disk(home)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]


def test_queue_is_bounded_and_keeps_the_newest(home, monkeypatch, caplog):
    monkeypatch.setattr(pd, "MAX_RECORDS", 3)
    with caplog.at_level(logging.WARNING):
        for i in range(5):
            pd.enqueue_messages(EOA, msgs(f"m{i}"), vault=VAULT)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["m2", "m3", "m4"]
    assert "dropping the 1 oldest" in caplog.text
    monkeypatch.setattr(pd, "MAX_BYTES", 10)
    pd.enqueue_messages(EOA, msgs("old"), vault=VAULT)
    pd.enqueue_messages(EOA, msgs("new"), vault=VAULT)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["new"]


def _worker(home: str, tag: str) -> None:
    os.environ["HOME"] = home
    for i in range(15):
        assert pd.enqueue_messages(EOA, msgs(f"{tag}-{i}"), vault=VAULT)


def test_two_processes_share_the_queue_and_migrate_once(home):
    legacy_queue(home, *[record(EOA, f"old-{i}") for i in range(10)])
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_worker, args=(str(home), t)) for t in ("a", "b")]
    for p in procs:
        p.start()
    for p in procs:
        p.join(60)
        assert p.exitcode == 0
    got = texts(pd.drain_pending(EOA, vault=VAULT))
    expected = [f"old-{i}" for i in range(10)] + [f"{t}-{i}" for t in "ab" for i in range(15)]
    assert sorted(got) == sorted(expected)


def old_format(path: Path, doc) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = encrypt(json.dumps(doc), KEY)
    path.write_text(body)
    return body


def _forgetter(home: str, tag: str) -> None:
    os.environ["HOME"] = home
    os.environ["TOTALRECLAW_STATE_DIR"] = str(Path(home) / ".totalreclaw")
    lg = ForgetLedger.for_owner(EOA, KEY)
    for i in range(15):
        assert lg.record(f"{tag}-{i}", f"fact {tag} {i}")


def test_two_processes_share_the_ledger_and_import_once(home):
    old = state_dir(home) / f"forgotten-{EOA}.enc"
    old_format(old, {"v": 1, "entries": [{"id": f"old-{i}", "text": "x", "at": i} for i in range(10)]})
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_forgetter, args=(str(home), t)) for t in ("a", "b")]
    for p in procs:
        p.start()
    for p in procs:
        p.join(60)
        assert p.exitcode == 0
    expected = [f"old-{i}" for i in range(10)] + [f"{t}-{i}" for t in "ab" for i in range(15)]
    assert sorted(e["id"] for e in ledger().entries()) == sorted(expected)
    assert not old.exists()


def test_the_binding_gets_bytes(home, monkeypatch):
    seen = []

    class Spy:
        @staticmethod
        def seal_local_file(key, role, owner, plaintext):
            seen.extend([type(key), type(plaintext)])
            return totalreclaw_core.seal_local_file(key, role, owner, plaintext)

        @staticmethod
        def open_local_file(key, role, owner, data):
            seen.extend([type(key), type(data)])
            return totalreclaw_core.open_local_file(key, role, owner, data)

        local_file_version = staticmethod(totalreclaw_core.local_file_version)

    monkeypatch.setattr(local_files, "_core", lambda: Spy)
    path = state_dir(home) / "x.sealed"
    sealed = local_files.SealedFile(path, bytearray(KEY), "forget-ledger", EOA)
    sealed.write_verified(bytearray(b"data"))
    assert seen and set(seen) == {bytes}


# -- forget ledger and pending store ------------------------------------------


def fact_entry(text: str, at: str = "2026-12-01T00:00:00Z") -> dict:
    return {"queued_at": at, "reason": "write_quota", "attempts": 0, "fact": {"text": text}}


LEDGER_DOC = {"v": 1, "entries": [{"id": "f1", "text": SECRET, "at": 1}]}
STORE_DOC = {"v": 1, "entries": [fact_entry(SECRET)]}


def ledger() -> ForgetLedger:
    return ForgetLedger.for_owner(EOA, KEY)


def store() -> PendingStoreQueue:
    return PendingStoreQueue.for_owner(EOA, KEY)


# role -> (factory, document, read, expected, old name, new name)
KINDS = {
    "forget-ledger": (
        ledger, LEDGER_DOC, lambda o: [e["id"] for e in o.entries()], ["f1"],
        f"forgotten-{EOA}.enc", f"forget-ledger-{EOA}.sealed",
    ),
    "pending-store": (
        store, STORE_DOC, lambda o: o.count(), 1,
        f"pending-store-{EOA}.enc", f"pending-store-{EOA}.sealed",
    ),
}


def paths(home: Path, role: str) -> tuple[Path, Path]:
    return state_dir(home) / KINDS[role][4], state_dir(home) / KINDS[role][5]


def opened(role: str, path: Path) -> dict:
    """The sealed document, without the note of the old file merged into it."""
    doc = json.loads(totalreclaw_core.open_local_file(KEY, role, EOA, path.read_bytes()))
    doc.pop("imported", None)
    return doc


def test_file_names_use_the_lowercase_eoa(home):
    mixed = "0x" + "AbCd" * 10
    assert ForgetLedger.for_owner(mixed, KEY).path.name == f"forget-ledger-{mixed.lower()}.sealed"
    assert PendingStoreQueue.for_owner(mixed, KEY).path.name == f"pending-store-{mixed.lower()}.sealed"


@pytest.mark.parametrize("role", KINDS)
def test_old_file_is_imported_and_removed(home, role, caplog):
    make, doc, read, expected, _, _ = KINDS[role]
    old, new = paths(home, role)
    old_format(old, doc)
    with caplog.at_level(logging.WARNING):
        assert read(make()) == expected
    assert not old.exists() and new.read_bytes().startswith(b"\x89TRL\x01") and mode(new) == 0o600
    assert opened(role, new) == doc
    assert "imported 1 of 1" in caplog.text and SECRET not in caplog.text
    assert read(make()) == expected


def test_an_old_ledger_written_again_is_merged_and_never_replaces(home):
    lg = ledger()
    lg.record("f1", "kept from the new file")
    old, new = paths(home, "forget-ledger")
    # An older client, which does not see the new file, writes its own.
    old_format(old, {"v": 1, "entries": [
        {"id": "f1", "text": "stale copy", "at": 1}, {"id": "f2", "text": "forgotten later", "at": 2},
    ]})
    got = {e["id"]: e["text"] for e in lg.entries()}
    assert got == {"f1": "kept from the new file", "f2": "forgotten later"}
    assert not old.exists() and len(opened("forget-ledger", new)["entries"]) == 2


def test_an_old_pending_store_written_again_is_appended_without_duplicates(home):
    st = store()
    st.add([{"text": "new one"}], reason="write_quota")
    old, new = paths(home, "pending-store")
    (mine,) = opened("pending-store", new)["entries"]
    old_format(old, {"v": 1, "entries": [{**mine, "attempts": 3}, fact_entry("from the old client")]})
    taken = store().take(10)
    assert sorted(e["fact"]["text"] for e in taken) == ["from the old client", "new one"]
    assert [e["attempts"] for e in taken if e["fact"]["text"] == "new one"] == [0]


@pytest.mark.parametrize("role", KINDS)
def test_old_file_with_another_shape_is_left_alone(home, role):
    make, _, read, _, _, _ = KINDS[role]
    old, new = paths(home, role)
    body = old_format(old, {"type": "claim", "text": SECRET})
    obj = make()
    assert read(obj) in ([], 0)
    assert old.read_text() == body
    if role == "forget-ledger":
        assert obj.unreadable


@pytest.mark.parametrize("role", KINDS)
@pytest.mark.parametrize("crash_at", ["before_new_file", "before_old_removed"])
def test_crash_during_import_loses_nothing(home, monkeypatch, role, crash_at):
    make, doc, read, expected, _, _ = KINDS[role]
    old, new = paths(home, role)
    old_format(old, doc)

    class Crash(BaseException):
        pass

    with monkeypatch.context() as m:
        real = Path.unlink

        def crash(*args, **kwargs):
            if crash_at == "before_new_file" or args[0] == staged(old):
                raise Crash()
            return real(*args, **kwargs)

        if crash_at == "before_new_file":
            m.setattr(os, "replace", crash)
        else:
            m.setattr(Path, "unlink", crash)
        with pytest.raises(Crash):
            read(make())
    assert old.exists() or staged(old).exists()
    assert read(make()) == expected
    assert not old.exists() and opened(role, new) == doc


@pytest.mark.parametrize("role", KINDS)
def test_old_file_stays_until_the_new_one_reads_back(home, monkeypatch, role):
    make, doc, read, expected, _, _ = KINDS[role]
    old, _ = paths(home, role)
    old_format(old, doc)

    def garbled(path, data):
        path.write_bytes(data[:-1])

    monkeypatch.setattr(local_files, "write_atomic", garbled)
    assert read(make()) == expected
    assert staged(old).exists()


@pytest.mark.parametrize("role", KINDS)
@pytest.mark.parametrize("swap", ["role", "owner", "flip", "garbage", "old_garbage"])
def test_a_file_that_does_not_open_is_kept_aside(home, role, swap, caplog):
    make, doc, read, _, _, _ = KINDS[role]
    old, new = paths(home, role)
    plaintext = json.dumps(doc).encode()
    new.parent.mkdir(parents=True)
    path = new
    if swap == "role":
        other = "pending-store" if role == "forget-ledger" else "forget-ledger"
        data = totalreclaw_core.seal_local_file(KEY, other, EOA, plaintext)
    elif swap == "owner":
        data = totalreclaw_core.seal_local_file(KEY, role, OTHER_EOA, plaintext)
    elif swap == "flip":
        good = totalreclaw_core.seal_local_file(KEY, role, EOA, plaintext)
        data = good[:40] + bytes([good[40] ^ 1]) + good[41:]
    else:
        data = b"not base64 at all"
        path = old if swap == "old_garbage" else new
    path.write_bytes(data)
    obj = make()
    with caplog.at_level(logging.WARNING):
        assert read(obj) in ([], 0)
    (aside,) = path.parent.glob(path.name + ".unreadable-*")
    assert aside.read_bytes() == data and mode(aside) == 0o600
    assert SECRET not in caplog.text


def test_an_unreadable_ledger_says_so_on_every_check(home, caplog):
    _, new = paths(home, "forget-ledger")
    new.parent.mkdir(parents=True)
    new.write_bytes(b"\x89TRL\x01damaged")
    lg = ledger()
    for _ in range(2):
        caplog.clear()
        with caplog.at_level(logging.WARNING):
            assert lg.match(SECRET) is None
        assert "cannot be read" in caplog.text and lg.unreadable
    # A new process still knows, and new forgets are still recorded.
    assert ledger().unreadable
    assert ledger().record("f9", "forgotten after the damage") is True
    again = ledger()
    assert [e["id"] for e in again.entries()] == ["f9"] and again.unreadable


def test_a_ledger_from_a_newer_version_is_not_touched(home, caplog):
    _, new = paths(home, "forget-ledger")
    new.parent.mkdir(parents=True)
    new.write_bytes(b"\x89TRL\x02newer")
    lg = ledger()
    with caplog.at_level(logging.WARNING):
        assert lg.record("f1", SECRET) is False
    assert new.read_bytes() == b"\x89TRL\x02newer" and lg.unreadable and "cannot be read" in caplog.text


def test_a_file_that_cannot_be_read_is_never_overwritten(home, monkeypatch):
    lg = ledger()
    lg.record("f1", SECRET)
    new = lg.path
    before = new.read_bytes()
    real = local_files.read_regular

    def no_read(path):
        if path == new:
            raise PermissionError("no")
        return real(path)

    with monkeypatch.context() as m:
        m.setattr(local_files, "read_regular", no_read)
        other = ledger()
        assert other.record("f2", "another") is False and other.unreadable
    assert new.read_bytes() == before


def test_ledger_and_store_on_core_without_the_functions_keep_the_old_format(home, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(local_files, "_core", lambda: None)
        lg, st = ledger(), store()
        assert lg.record("f1", SECRET) is True
        assert st.add([{"text": SECRET}], reason="write_quota") == 1
        for role, path in (("forget-ledger", lg.path), ("pending-store", st.path)):
            assert path == paths(home, role)[0] and mode(path) == 0o600
            assert not path.read_bytes().startswith(b"\x89TRL")
        assert [e["id"] for e in ledger().entries()] == ["f1"] and store().count() == 1
    assert_no_text_on_disk(home)
    # The core is upgraded: both are imported.
    assert [e["id"] for e in ledger().entries()] == ["f1"] and store().count() == 1
    assert not any(p.suffix == ".enc" for p in files(home))


def test_core_downgrade_never_touches_a_sealed_file(home, monkeypatch):
    ledger().record("f1", SECRET)
    store().add([{"text": SECRET}], reason="write_quota")
    sealed = [paths(home, role)[1] for role in KINDS]
    before = [p.read_bytes() for p in sealed]
    with monkeypatch.context() as m:
        m.setattr(local_files, "_core", lambda: None)
        lg = ledger()
        assert lg.entries() == [] and lg.unreadable
        assert lg.record("f2", "something else") is True  # in the old file
        assert store().add([{"text": "something else"}], reason="write_quota") == 1
        store().take(5)
    assert [p.read_bytes() for p in sealed] == before
    assert sorted(e["id"] for e in ledger().entries()) == ["f1", "f2"]


# -- a Hermes run -------------------------------------------------------------


def test_no_conversation_text_on_disk_after_a_run(home, monkeypatch):
    """Finalize out of time journals the conversation; a later drain reads it."""
    from totalreclaw.hermes import hooks
    from totalreclaw.hermes.state import PluginState

    monkeypatch.setenv("TOTALRECLAW_FINALIZE_STAGE_ESTIMATE_SECONDS", "12")
    monkeypatch.setenv("TOTALRECLAW_FINALIZE_BUDGET_SECONDS", "8")
    monkeypatch.setenv("TOTALRECLAW_PENDING_DRAIN_WORKER", "off")
    monkeypatch.setattr(hooks, "_stage_seconds", {})  # measured by earlier tests
    with patch.dict(os.environ, {}, clear=False), patch.object(Path, "exists", return_value=False):
        state = PluginState()
    client = MagicMock()
    client.local_vault = VAULT
    client.eoa_address = EOA
    client.resolved_wallet_address = SA
    state._client = client
    state.start_session(external_id="s1")
    state.add_message("user", SECRET)
    state.add_message("assistant", "noted: " + SECRET)

    hooks.on_session_finalize(state, session_id="s1", reason="cli_close")

    assert sealed_queue(home).exists()
    assert_no_text_on_disk(home)
    batches = pd.drain_pending([EOA, SA], vault=VAULT, with_meta=True)
    assert any(SECRET in m["content"] for b in batches for m in b["messages"])
    assert_no_text_on_disk(home)


def test_a_real_client_seals_all_three_files(home):
    from totalreclaw.agent import lifecycle
    from totalreclaw.client import TotalReclaw

    phrase = "abandon " * 11 + "about"  # public BIP-39 test vector
    client = TotalReclaw(mnemonic=phrase, relay_url="https://api-staging.totalreclaw.xyz")
    state = MagicMock()
    state.get_client.return_value = client
    vault = lifecycle._local_vault(state)
    assert vault.eoa == client.eoa_address and "key=" not in repr(vault)

    pd.enqueue_messages(client.eoa_address.lower(), msgs(), vault=vault)
    client.forget_ledger.record("f1", SECRET)
    assert client.pending_store.add([{"text": SECRET}], reason="write_quota") == 1

    written = [p for p in files(home) if p.suffix == ".sealed"]
    assert len(written) == 3
    assert all(p.read_bytes().startswith(b"\x89TRL\x01") for p in written)
    assert_no_text_on_disk(home)
