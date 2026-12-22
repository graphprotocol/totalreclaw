"""Sealed local state files (#945): the pending-extraction queue, the forget
ledger and the pending store. All state is under a temporary HOME.
"""
from __future__ import annotations

import json
import logging
import multiprocessing
import os
import stat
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
    return state_dir(home) / f"pending-extract-{EOA}.enc"


def texts(batches) -> list[str]:
    return [b[0]["content"] for b in batches]


# -- pending-extract queue ---------------------------------------------------


def test_queue_is_sealed_private_and_round_trips(home):
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) is True
    path = sealed_queue(home)
    assert path.read_bytes().startswith(b"TRLF\x01")
    assert mode(path) == 0o600 and mode(path.parent) == 0o700
    assert_no_text_on_disk(home)
    assert not (state_dir(home) / ".pending_extract.jsonl").exists()
    assert pd.has_pending(EOA, vault=VAULT) and pd.count_pending(EOA, vault=VAULT) == 1
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]
    assert not path.exists()
    assert_no_text_on_disk(home)


def test_no_vault_keeps_the_batch_in_memory_only(home):
    assert pd.enqueue_messages(EOA, msgs(), token="t") is True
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
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) is True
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
    path.write_bytes(b"TRLF\x02something newer")
    assert not pd.is_durable(VAULT)
    assert pd.enqueue_messages(EOA, msgs(), vault=VAULT) is True
    assert path.read_bytes() == b"TRLF\x02something newer"
    assert_no_text_on_disk(home)
    assert texts(pd.drain_pending(EOA, vault=VAULT)) == [SECRET]  # held in memory


def test_migrates_the_plaintext_queue_once(home):
    legacy = legacy_queue(
        home, record(EOA, "first " + SECRET), record(SA, "second " + SECRET, "2026-12-02T00:00:00Z"),
    )
    stale = state_dir(home) / ".pending_extract.abc.tmp"
    stale.write_text(json.dumps(record(EOA, "first " + SECRET)))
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


def test_migration_keeps_unreadable_lines_aside(home, caplog):
    legacy = legacy_queue(home, record(EOA, "good"), '{"owner": "cut off ' + SECRET)
    with caplog.at_level(logging.DEBUG):
        assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["good"]
    assert not legacy.exists()
    (aside,) = state_dir(home).glob(".pending_extract.jsonl.unreadable-*")
    assert SECRET in aside.read_text() and mode(aside) == 0o600
    assert "good" not in aside.read_text()
    assert SECRET not in caplog.text


def test_unreadable_old_queue_is_renamed_aside(home, monkeypatch, caplog):
    legacy = legacy_queue(home, record(EOA, SECRET))
    real = Path.read_bytes

    def boom(self):
        if self == legacy:
            raise PermissionError("no")
        return real(self)

    monkeypatch.setattr(Path, "read_bytes", boom)
    with caplog.at_level(logging.WARNING):
        assert pd.drain_pending(EOA, vault=VAULT) == []
    monkeypatch.setattr(Path, "read_bytes", real)
    (aside,) = state_dir(home).glob(".pending_extract.jsonl.unreadable-*")
    assert SECRET in aside.read_text() and mode(aside) == 0o600
    assert not legacy.exists() and SECRET not in caplog.text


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
            if self == legacy:
                raise Crash()
            return real(self, *a, **kw)
        monkeypatch.setattr(Path, "unlink", crash)
    with pytest.raises(Crash):
        pd.drain_pending(EOA, vault=VAULT)
    monkeypatch.undo()
    monkeypatch.setenv("HOME", str(home))
    assert legacy.exists()
    assert sealed_queue(home).exists() == (crash_at == "before_old_removed")

    assert texts(pd.drain_pending(EOA, vault=VAULT)) == ["one " + SECRET, "two " + SECRET]
    assert not legacy.exists()
    assert_no_text_on_disk(home)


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


# -- forget ledger and pending store ------------------------------------------


def old_format(path: Path, doc: dict) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    body = encrypt(json.dumps(doc), KEY)
    path.write_text(body)
    return body


LEDGER_DOC = {"v": 1, "entries": [{"id": "f1", "text": SECRET, "at": 1}]}
STORE_DOC = {"v": 1, "entries": [{"queued_at": "x", "reason": "write_quota", "attempts": 0,
                                  "fact": {"text": SECRET}}]}


def ledger() -> ForgetLedger:
    return ForgetLedger.for_owner(EOA, KEY)


def store() -> PendingStoreQueue:
    return PendingStoreQueue.for_owner(EOA, KEY)


KINDS = {
    "forget-ledger": (ledger, LEDGER_DOC, lambda o: [e["id"] for e in o.entries()], ["f1"]),
    "pending-store": (store, STORE_DOC, lambda o: o.count(), 1),
}


@pytest.mark.parametrize("role", KINDS)
def test_old_format_is_migrated_on_first_read(home, role):
    make, doc, read, expected = KINDS[role]
    obj = make()
    old_format(obj.path, doc)
    assert read(obj) == expected
    data = obj.path.read_bytes()
    assert data.startswith(b"TRLF\x01") and mode(obj.path) == 0o600
    assert json.loads(totalreclaw_core.open_local_file(KEY, role, EOA, data)) == doc
    assert read(make()) == expected


@pytest.mark.parametrize("role", KINDS)
def test_crash_during_migration_keeps_the_old_file(home, monkeypatch, role):
    make, doc, read, expected = KINDS[role]
    path = make().path
    body = old_format(path, doc)

    class Crash(BaseException):
        pass

    def crash(*_a, **_kw):
        raise Crash()

    with monkeypatch.context() as m:
        m.setattr(os, "replace", crash)
        with pytest.raises(Crash):
            read(make())
    assert path.read_text() == body
    assert read(make()) == expected


@pytest.mark.parametrize("role", KINDS)
@pytest.mark.parametrize("swap", ["role", "owner", "flip", "garbage"])
def test_unreadable_file_is_kept_aside(home, role, swap, caplog):
    make, doc, read, expected = KINDS[role]
    obj = make()
    plaintext = json.dumps(doc).encode()
    obj.path.parent.mkdir(parents=True)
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
    obj.path.write_bytes(data)
    with caplog.at_level(logging.WARNING):
        assert read(obj) in ([], 0)
    (aside,) = obj.path.parent.glob(obj.path.name + ".unreadable-*")
    assert aside.read_bytes() == data and mode(aside) == 0o600
    assert SECRET not in caplog.text


def test_ledger_and_store_on_core_without_the_functions_keep_the_old_format(home, monkeypatch):
    monkeypatch.setattr(local_files, "_core", lambda: None)
    lg, st = ledger(), store()
    lg.record("f1", SECRET)
    assert st.add([{"text": SECRET}], reason="write_quota") == 1
    for path in (lg.path, st.path):
        assert not path.read_bytes().startswith(b"TRLF") and mode(path) == 0o600
    assert [e["id"] for e in ledger().entries()] == ["f1"] and store().count() == 1
    assert_no_text_on_disk(home)


def test_core_downgrade_never_overwrites_a_sealed_file(home, monkeypatch):
    lg, st = ledger(), store()
    lg.record("f1", SECRET)
    st.add([{"text": SECRET}], reason="write_quota")
    before = lg.path.read_bytes(), st.path.read_bytes()
    monkeypatch.setattr(local_files, "_core", lambda: None)
    ledger().record("f2", "something else")
    assert store().add([{"text": "something else"}], reason="write_quota") == 0
    assert store().take(5) == []
    assert (lg.path.read_bytes(), st.path.read_bytes()) == before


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

    written = [p for p in files(home) if p.suffix == ".enc"]
    assert len(written) == 3
    assert all(p.read_bytes().startswith(b"TRLF\x01") for p in written)
    assert_no_text_on_disk(home)
