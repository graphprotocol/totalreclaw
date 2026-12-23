"""Third and fourth audit of #945: the changes held in memory, and the claim of
a session that ends."""
from __future__ import annotations

import threading
import time

import pytest

from totalreclaw import local_files
from totalreclaw.agent import lifecycle
from totalreclaw.agent import pending_drain as pd
from totalreclaw.agent import pending_store as ps
from totalreclaw.forget_guard import _UNWRITTEN
from totalreclaw.hermes import drain_worker, hooks

from .test_hermes_drain_worker_835 import (  # noqa: F401 - ``env`` is a fixture
    OWNER, QUEUE_VAULT, _finalize, _journal_backlog, _state, _worker, env,
)
from .test_local_files_945_audit import (  # noqa: F401 - ``state`` is a fixture
    SECRET, ledger, state, store,
)


def _busy(path, *a, **kw):
    raise local_files.LockBusy("busy")


def _ids(entries):
    return sorted(e["id"] for e in entries)


@pytest.fixture
def durable(env, monkeypatch):
    """The queue file of ``env``, sealed with ``QUEUE_VAULT``."""
    monkeypatch.setattr(hooks, "_local_vault", lambda st: QUEUE_VAULT)
    monkeypatch.setattr(lifecycle, "_local_vault", lambda st: QUEUE_VAULT)
    return env


# -- R1: a session that ends is not a crash ------------------------------------


def test_a_session_that_ends_during_a_batch_gives_the_claim_back(durable, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    registered: list = []
    monkeypatch.setattr(drain_worker.atexit, "register", registered.append)
    w = _worker()

    def session_ends(wstate, batches):
        w._give_back()  # what atexit runs while the model is still answering
        (record,) = pd._load(QUEUE_VAULT, durable, frozenset({OWNER.lower()}))
        assert "claim" not in record and record["claims"] == 0
        raise SystemExit

    monkeypatch.setattr(hooks, "_drain_batches", session_ends)
    with pytest.raises(SystemExit):
        w._drain_one(_state(), [OWNER])
    monkeypatch.setattr(w, "_thread_main", lambda st: None)
    assert w.start(_state()) and registered == [w._give_back]


# -- N1: a requeue in memory only keeps the record on disk ----------------------


def _requeued_in_memory_only(state, *a, **kw):
    state._requeue_in_memory = True
    state.mark_messages_processed()
    return []


def _on_disk(env) -> int:
    return len(pd._load(QUEUE_VAULT, env, frozenset({OWNER.lower()})))


def test_finalize_keeps_its_record_when_the_requeue_is_in_memory_only(durable, monkeypatch):
    monkeypatch.setattr(hooks, "_auto_extract", _requeued_in_memory_only)
    monkeypatch.setenv(drain_worker.DISABLE_ENV, "off")
    monkeypatch.setenv(hooks._FINALIZE_BUDGET_ENV, "100")
    _finalize(_state("turn"))
    assert _on_disk(durable) == 1


def test_a_drain_keeps_its_record_when_the_requeue_is_in_memory_only(durable, monkeypatch):
    _journal_backlog(monkeypatch, 1)
    monkeypatch.setattr(hooks, "_auto_extract", _requeued_in_memory_only)
    hooks._drain_batches(_state(), pd.claim_pending([OWNER], vault=QUEUE_VAULT))
    assert _on_disk(durable) == 1


# -- R2: the later of a forget and a release wins --------------------------------


def test_a_forget_after_an_unwritten_release_wins(state, monkeypatch):
    assert ledger().record("id-1", SECRET)
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        ledger().release_ids(["id-1"])
    assert ledger().record("id-1", SECRET) is True
    assert _ids(ledger().entries()) == ["id-1"]
    assert _ids(ledger()._load_stored()) == ["id-1"]


def test_a_release_after_an_unwritten_forget_wins(state, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        ledger().record("id-1", SECRET)
    real = local_files.file_lock
    calls: list = []

    def busy_once(path, *a, **kw):  # the retry before the release fails
        calls.append(path)
        if len(calls) == 1:
            raise local_files.LockBusy("busy")
        return real(path, *a, **kw)

    monkeypatch.setattr(local_files, "file_lock", busy_once)
    ledger().release_ids(["id-1"])
    assert ledger().entries() == [] and not ledger().unsaved


# -- R3: two threads add at once ------------------------------------------------


def _add_at_once(tags):
    threads = [
        threading.Thread(target=lambda t=t: store().add([{"text": t}], reason="not_sent"))
        for t in tags
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)


def _texts(entries):
    return sorted(e["fact"]["text"] for e in entries)


@pytest.fixture
def slow_keep(monkeypatch):
    """Widen the gap between reading and replacing what is held in memory."""
    real = ps.PendingStoreQueue._unwritten

    def slow(self):
        held = real(self)
        time.sleep(0.05)
        return held

    monkeypatch.setattr(ps.PendingStoreQueue, "_unwritten", slow)


def test_adds_at_once_on_a_busy_lock_lose_none(state, monkeypatch, slow_keep):
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        _add_at_once("abcd")
    assert _texts(ps._UNWRITTEN[str(store().path)]) == list("abcd")


def test_a_held_fact_is_written_once(state, monkeypatch, slow_keep):
    with monkeypatch.context() as m:
        m.setattr(local_files, "file_lock", _busy)
        store().add([{"text": "held"}], reason="not_sent")
    _add_at_once("abcdef")
    assert _texts(store()._load()) == sorted([*"abcdef", "held"])


# -- R4, R7, R8 -------------------------------------------------------------------


def test_a_busy_lock_does_not_hide_what_is_on_disk(state, monkeypatch):
    assert ledger().record("id-1", SECRET)
    monkeypatch.setattr(local_files, "file_lock", _busy)
    assert ledger().match(SECRET)


def test_a_file_marked_stuck_is_read_again(state):
    lg = ledger()
    assert lg.record("id-1", SECRET)
    lg._file._sealed_stuck = True  # what a check that met a busy lock leaves
    assert lg.record("id-2", "another fact") is True and not lg.unsaved


def test_a_forget_is_known_while_it_waits_for_the_lock(state, monkeypatch):
    seen: list = []
    real = local_files.file_lock

    def waiting(path, *a, **kw):
        if not seen:
            seen.append(None)
            seen.append(ledger().match(SECRET))
        return real(path, *a, **kw)

    monkeypatch.setattr(local_files, "file_lock", waiting)
    assert ledger().record("id-1", SECRET) is True
    assert seen[1]


def test_the_unwritten_forgets_are_limited(state, monkeypatch):
    monkeypatch.setattr(type(ledger()), "MAX_ENTRIES", 3)
    monkeypatch.setattr(local_files, "file_lock", _busy)
    lg = ledger()
    for i in range(5):
        lg.record(f"id-{i}", f"fact {i}")
    assert list(_UNWRITTEN[str(lg.path)]) == ["id-2", "id-3", "id-4"]


def test_a_fact_held_during_a_save_stays_held(state, monkeypatch):
    queue = store()
    real = ps.PendingStoreQueue._save

    def save_while_another_thread_holds_one(self, entries):
        done = real(self, entries)
        monkeypatch.setattr(ps.PendingStoreQueue, "_save", real)
        self._keep([{"queued_at": "2026-01-01T00:00:00Z", "attempts": 0, "fact": {"text": "late"}}])
        return done

    monkeypatch.setattr(ps.PendingStoreQueue, "_save", save_while_another_thread_holds_one)
    assert queue.add([{"text": "first"}], reason="not_sent") == 1
    queue.add([{"text": "next"}], reason="not_sent")
    assert _texts(queue._load()) == ["first", "late", "next"]
