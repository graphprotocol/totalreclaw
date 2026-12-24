"""Second audit of #945: what happens when a write fails or a lock is busy."""
from __future__ import annotations

import asyncio
import errno
import json
import multiprocessing
import time

import pytest

from totalreclaw import local_files
from totalreclaw.agent import pending_drain as pd
from totalreclaw.agent import pending_store as ps
from totalreclaw.crypto import encrypt

from .test_local_files_945_audit import (  # noqa: F401 - ``state`` is a fixture
    EOA, KEY, SECRET, VAULT, add, claim, ledger, msgs, records, state, store,
)


def _busy(path, *a, **kw):
    raise local_files.LockBusy("busy")


def _enqueue(text=SECRET, **kwargs):
    return pd.enqueue_messages(EOA, msgs(text), vault=VAULT, **kwargs)


# -- N1: only "disk" means saved -----------------------------------------------


def test_enqueue_says_where_the_batch_is(state, monkeypatch):
    assert _enqueue("a") == "disk"
    with monkeypatch.context() as m:
        m.setattr(pd, "file_lock", _busy)
        assert _enqueue("b") == "memory"


@pytest.fixture
def hooks_state(state, monkeypatch):
    from totalreclaw.hermes import hooks

    marked: list = []
    holder = type("S", (), {"mark_messages_processed": lambda self: marked.append(True)})()
    monkeypatch.setattr(hooks, "_local_vault", lambda s: VAULT)
    monkeypatch.setattr(hooks, "_owner_address", lambda s: EOA)
    return hooks, holder, marked


def test_finalize_does_not_defer_into_memory(hooks_state, monkeypatch):
    hooks, holder, marked = hooks_state
    with monkeypatch.context() as m:
        m.setattr(pd, "file_lock", _busy)
        assert hooks._defer_conversation(holder, msgs(), False) is False
    assert not marked and not pd._MEMORY  # extracted now, so no second copy
    assert hooks._defer_conversation(holder, msgs(), False) is True and marked


@pytest.mark.parametrize("on_disk", [True, False])
def test_the_shutdown_note_says_when_the_messages_are_lost(state, monkeypatch, on_disk):
    from totalreclaw.agent import lifecycle

    notes: list = []

    class S:
        def set_quota_warning(self, note):
            notes.append(note)

    def shut_down(*a, **kw):
        raise lifecycle.InterpreterShutdownError("x")

    monkeypatch.setattr(lifecycle, "_auto_extract_inner", shut_down)
    monkeypatch.setattr(lifecycle, "_owner_address", lambda s: EOA)
    monkeypatch.setattr(lifecycle, "_local_vault", lambda s: VAULT)
    if not on_disk:
        monkeypatch.setattr(pd, "file_lock", _busy)
    st = S()
    st.get_unprocessed_messages = lambda: msgs()
    st.has_unprocessed_messages = lambda: True
    st.get_client = lambda: type("C", (), {"_relay": None})()
    st.is_configured = lambda: True
    st.get_max_facts_per_extraction = lambda: 5
    lifecycle.auto_extract(st, mode="full", llm_config=None)
    (note,) = notes
    assert ("will not be added" in note) is (not on_disk)
    assert getattr(st, "_requeue_in_memory", False) is (not on_disk)


# -- N2: a batch that always kills the process ----------------------------------


def _kill(state, monkeypatch, now):
    """A later process: every earlier claim is void."""
    monkeypatch.setattr(pd.time, "time", lambda: now)


def test_a_killing_batch_goes_last_and_is_then_left(state, monkeypatch, caplog):
    _enqueue("killer")
    _enqueue("behind")
    now = time.time()
    taken = []
    for i in range(12):
        _kill(state, monkeypatch, now + 700 * (i + 1))
        batch = claim(limit=1)
        if not batch:
            break
        taken.append(batch[0]["messages"][0]["content"])
        if "behind" in taken[-1]:
            pd.discard_record(batch[0]["token"], vault=VAULT)
    assert "behind" in taken[1]
    assert len(taken) == pd.MAX_CLAIMS + 1
    assert [r["messages"] for r in records(state)] == [msgs("killer")]
    assert not pd.has_pending(EOA, vault=VAULT)
    assert sum("never finished" in r.message for r in caplog.records) == 1


def test_a_released_claim_is_not_counted(state):
    _enqueue()
    for _ in range(pd.MAX_CLAIMS + 3):
        (batch,) = claim()
        pd.release_record(batch["token"], vault=VAULT)
    assert records(state)[0]["claims"] == 0


# -- N6 -----------------------------------------------------------------------


def test_a_taken_over_claim_gets_a_new_token(state, monkeypatch):
    _enqueue()
    (first,) = claim()
    _kill(state, monkeypatch, time.time() + 700)
    (second,) = claim()
    assert second["token"] != first["token"]
    assert pd.release_record(first["token"], vault=VAULT) is False
    assert "claim" in records(state)[0]


# -- N3: a write that fails is not only in the log ------------------------------


def test_a_forget_that_cannot_be_written_counts_and_is_written_later(state, monkeypatch):
    lg = ledger()
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        assert lg.record("id-1", SECRET) is False
        assert lg.unsaved
        assert ledger().match(SECRET)  # any instance of this process
    assert ledger().match(SECRET) and not lg.unsaved
    assert [e["id"] for e in ledger()._load_stored()] == ["id-1"]


def test_a_release_that_cannot_be_written_counts_and_is_written_later(state, monkeypatch):
    assert ledger().record("id-1", SECRET)
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        assert ledger().release_counts(SECRET) == (1, 1)
        assert not ledger().match(SECRET) and ledger().unsaved
    assert not ledger().match(SECRET) and not ledger().unsaved
    assert ledger()._load_stored() == []


def test_facts_that_cannot_be_queued_are_kept_told_and_written_later(state, monkeypatch):
    queue = store()
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        assert queue.add([{"text": SECRET}], reason="not_sent") == 0
    assert queue.count() == 1
    assert "could not be saved" in queue.take_unsaved_notice()
    assert queue.take_unsaved_notice() is None
    assert [e["fact"]["text"] for e in queue.take(5)] == [SECRET]
    assert not ps._UNWRITTEN.get(str(queue.path))
    assert len(store()._load()) == 1


# -- N4, N5: the lock ----------------------------------------------------------


@pytest.fixture
def held(state):
    """A lock that another open file holds."""
    fcntl = pytest.importorskip("fcntl")
    state.mkdir(parents=True)
    path = state / "x.lock"
    with open(path, "w") as other:
        fcntl.flock(other, fcntl.LOCK_EX)
        yield path


def _try(path) -> float:
    started = time.monotonic()
    with pytest.raises(local_files.LockBusy):
        with local_files.file_lock(path):
            pass
    return time.monotonic() - started


def test_a_busy_lock_is_waited_for_once(held, monkeypatch):
    monkeypatch.setattr(local_files, "LOCK_TIMEOUT_S", 0.5)
    assert _try(held) >= 0.5
    assert _try(held) < 0.2


def test_no_wait_on_the_event_loop(held, monkeypatch):
    monkeypatch.setattr(local_files, "LOCK_TIMEOUT_S", 3.0)

    async def run():
        return _try(held)

    assert asyncio.run(run()) < 1.0


@pytest.mark.parametrize("code", [errno.ENOLCK, errno.ENOSYS, errno.EOPNOTSUPP])
def test_a_file_system_without_locks_still_saves(state, monkeypatch, caplog, code):
    def flock(fd, op):
        raise OSError(code, "no locks")

    monkeypatch.setattr(local_files.fcntl, "flock", flock)
    monkeypatch.setattr(local_files, "_warned_no_locks", False)
    assert ledger().record("id-1", SECRET)
    assert _enqueue() == "disk"
    assert sum("no file locks" in r.message for r in caplog.records) == 1


# -- N7 -----------------------------------------------------------------------


def test_a_planted_import_file_does_not_hide_the_old_one(state):
    state.mkdir(parents=True)
    old = {"v": 1, "entries": [{"id": "old", "text": SECRET, "at": 1}]}
    state.joinpath(f"forgotten-{EOA}.enc").write_text(encrypt(json.dumps(old), KEY))
    state.joinpath(f"forgotten-{EOA}.enc.importing").write_text(encrypt('{"other": 1}', KEY))
    assert [e["id"] for e in ledger().entries()] == ["old"]


# -- mutations that survived ----------------------------------------------------


def test_an_old_ledger_is_renamed_before_it_is_read_for_the_import(state, monkeypatch):
    """What an older version writes to the old name during the import stays."""
    state.mkdir(parents=True)
    legacy = state / f"forgotten-{EOA}.enc"

    def old_file(fact_id):
        doc = {"v": 1, "entries": [{"id": fact_id, "text": f"text of {fact_id}", "at": 1}]}
        legacy.write_text(encrypt(json.dumps(doc), KEY))

    old_file("first")
    real = local_files.SealedFile.write_verified
    once: list = []

    def write_then_old_version_writes(self, data):
        real(self, data)
        if not once:
            once.append(True)
            old_file("second")

    monkeypatch.setattr(local_files.SealedFile, "write_verified", write_then_old_version_writes)
    ledger().entries()
    assert {e["id"] for e in ledger().entries()} == {"first", "second"}


def test_a_long_store_keeps_its_claim(state, monkeypatch):
    monkeypatch.setattr(ps, "CLAIM_REFRESH_S", 0.05)
    store().add([{"text": "a"}], reason="not_sent")
    queue = store()
    taken = queue.take(5)
    before = queue._load()[0]["claim"]["at"]
    with queue.holding(taken):
        deadline = time.monotonic() + 5
        while queue._load()[0]["claim"]["at"] == before and time.monotonic() < deadline:
            time.sleep(0.02)
    assert queue._load()[0]["claim"]["at"] > before


def test_a_drain_out_of_time_gives_the_rest_back(hooks_state, monkeypatch):
    hooks, holder, _ = hooks_state
    _enqueue("one")
    _enqueue("two")
    batches = claim()
    holder.add_message = lambda role, content: None
    holder.mark_messages_processed = lambda: None
    monkeypatch.setattr(hooks, "_finalize_budget_s", lambda: 0.0)
    monkeypatch.setattr(hooks, "_auto_extract_queueing", lambda *a, **kw: [])
    monkeypatch.setattr(hooks, "_get_hermes_llm_config", lambda: None)
    monkeypatch.setattr(hooks, "_stage_estimate", lambda name: 1.0)
    hooks._drain_batches(holder, batches)
    (left,) = records(pd._pending_path().parent)
    assert left["messages"] == msgs("two") and "claim" not in left


# -- three processes that forget at the same time -------------------------------

_FORGETS = 40


def _forget_worker(tag: str, go) -> None:
    async def run():
        lg = ledger()
        go.wait(30)
        for i in range(_FORGETS):
            # as client.forget_fact does it: off the event loop
            assert await asyncio.to_thread(lg.record, f"{tag}-{i}", f"fact {tag} {i}")

    asyncio.run(run())


def test_three_processes_forgetting_at_once_lose_none(state):
    ctx = multiprocessing.get_context("fork")
    go = ctx.Event()
    workers = [ctx.Process(target=_forget_worker, args=(tag, go)) for tag in "abc"]
    for w in workers:
        w.start()
    go.set()
    for w in workers:
        w.join(120)
    assert [w.exitcode for w in workers] == [0, 0, 0]
    ids = {e["id"] for e in ledger().entries()}
    assert ids == {f"{tag}-{i}" for tag in "abc" for i in range(_FORGETS)}


def test_an_imported_old_ledger_is_gone_and_a_release_stays(state):
    state.mkdir(parents=True)
    legacy = state / f"forgotten-{EOA}.enc"
    doc = {"v": 1, "entries": [{"id": "old", "text": SECRET, "at": 1}]}
    legacy.write_text(encrypt(json.dumps(doc), KEY))
    assert ledger().release_counts(SECRET) == (1, 1)
    assert not legacy.exists() and ledger().entries() == []
