"""A kill at any moment may cost a repeat, never a loss (#945).

Each path runs in a forked process that is killed (SIGKILL) at a random moment.
Afterwards every item must be either recorded as done or still in a file.
``TOTALRECLAW_KILL_ROUNDS`` sets the number of kills per path (default 4).
"""
from __future__ import annotations

import json
import multiprocessing
import os
import random
import signal
import time
from unittest.mock import MagicMock

import pytest

from totalreclaw.agent import pending_drain as pd
from totalreclaw.agent.pending_store import PendingStoreQueue
from totalreclaw.crypto import encrypt
from totalreclaw.forget_guard import ForgetLedger
from totalreclaw.local_files import LocalVault

pytestmark = pytest.mark.skipif(not hasattr(os, "fork"), reason="needs fork")

EOA = "0x" + "ab" * 20
KEY = bytes(range(32))
VAULT = LocalVault(eoa=EOA, key=KEY)
ROUNDS = int(os.environ.get("TOTALRECLAW_KILL_ROUNDS", "4"))
ITEMS = [f"item-{i}" for i in range(12)]


def done(home, text: str) -> None:
    fd = os.open(home / "done.log", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
    os.write(fd, (text + "\n").encode())
    os.close(fd)


def done_items(home) -> set:
    path = home / "done.log"
    return set(path.read_text().split()) if path.exists() else set()


def queued() -> set:
    """Every queued text, claimed or not, without changing anything."""
    pending = pd._pending_path()
    status, plaintext = pd._sealed(VAULT, pending).read()
    lines = (plaintext or b"").split(b"\n")
    for path in (pending, pd._staged(pending)):
        if path.exists():
            lines += path.read_bytes().split(b"\n")
    out = set()
    for line in lines:
        if line.strip():
            out |= {m["content"] for m in json.loads(line)["messages"]}
    return out


def enqueue_all() -> None:
    for text in ITEMS:
        assert pd.enqueue_messages(EOA, [{"role": "user", "content": text}], vault=VAULT)


def write_old_queue() -> None:
    path = pd._pending_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(
        json.dumps({"owner": EOA, "messages": [{"role": "user", "content": t}]}) + "\n" for t in ITEMS
    ))


def old_entries(path, entries) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(encrypt(json.dumps({"v": 1, "entries": entries}), KEY))


# -- the paths --------------------------------------------------------------


def worker_drain(home) -> None:
    while True:
        batches = pd.claim_pending(EOA, limit=1, vault=VAULT)
        if not batches:
            return
        time.sleep(0.002)  # the model call
        done(home, batches[0]["messages"][0]["content"])
        pd.discard_record(batches[0]["token"], vault=VAULT)


def session_start_drain(home) -> None:
    from totalreclaw.hermes import hooks

    messages: list = []
    state = MagicMock()
    state.get_client.return_value.local_vault = VAULT
    state.has_unprocessed_messages.return_value = False
    state.add_message.side_effect = lambda role, content: messages.append(content)
    state.clear_messages.side_effect = messages.clear
    state.get_all_messages.side_effect = lambda: list(messages)

    def extract(*_args, **_kwargs):
        time.sleep(0.002)
        for text in messages:
            done(home, text)
        return []

    hooks._auto_extract_queueing = extract
    hooks._get_hermes_llm_config = lambda: None
    hooks._finalize_budget_s = lambda: 60.0
    hooks._drain_into_state(
        state, pd.claim_pending(EOA, limit=1, vault=VAULT),
        more=lambda n: pd.claim_pending(EOA, limit=min(n, len(ITEMS)), vault=VAULT),
    )


def store() -> PendingStoreQueue:
    return PendingStoreQueue.for_owner(EOA, KEY)


def store_drain(home) -> None:
    queue = store()
    while True:
        entries = queue.take(5)
        if not entries:
            return
        time.sleep(0.002)
        # The first try of each batch's first fact "fails": it is put back.
        retry = [e for e in entries[:1] if not e["attempts"]]
        for entry in entries[len(retry):]:
            done(home, entry["fact"]["text"])
        for entry in retry:
            entry["attempts"] = 1
        queue.put_back(retry)
        queue.finish(entries)


def stored() -> set:
    return {e["fact"]["text"] for e in store()._load()}


def forget(home) -> None:
    ledger = ForgetLedger.for_owner(EOA, KEY)
    for text in ITEMS:
        if ledger.record(text, text):
            done(home, text)


def forgotten() -> set:
    return {e["id"] for e in ForgetLedger.for_owner(EOA, KEY).entries()}


def old_queue_import(home) -> None:
    pd.has_pending(EOA, vault=VAULT)


def old_ledger(home) -> None:
    state_dir = pd._pending_path().parent
    old_entries(state_dir / f"forgotten-{EOA}.enc", [{"id": t, "text": t, "at": 1} for t in ITEMS])


def old_store(home) -> None:
    state_dir = pd._pending_path().parent
    old_entries(
        state_dir / f"pending-store-{EOA}.enc",
        [{"queued_at": "2026-12-01T00:00:00Z", "attempts": 0, "fact": {"text": t}} for t in ITEMS],
    )


def nothing() -> None:
    pass


# name -> (setup(home), run(home), still_there())
PATHS = {
    "queue-worker": (lambda h: enqueue_all(), worker_drain, queued),
    "queue-session-start": (lambda h: enqueue_all(), session_start_drain, queued),
    "queue-import": (lambda h: write_old_queue(), old_queue_import, queued),
    "store-drain": (lambda h: store().add([{"text": t} for t in ITEMS], reason="write_quota"), store_drain, stored),
    "store-import": (old_store, lambda h: store().count(), stored),
    "ledger-import": (old_ledger, lambda h: forgotten(), forgotten),
}


@pytest.fixture
def base(tmp_path, monkeypatch):
    def use(name: str):
        home = tmp_path / name
        home.mkdir()
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(home / ".totalreclaw"))
        pd.clear_memory_queue()
        return home

    return use


def kill_during(fn, home, after_s: float) -> bool:
    """Run *fn* and kill it after *after_s*. True when it had to be killed."""
    proc = multiprocessing.get_context("fork").Process(target=fn, args=(home,))
    proc.start()
    proc.join(after_s)
    killed = proc.is_alive()
    if killed:
        os.kill(proc.pid, signal.SIGKILL)
    proc.join(30)
    return killed


@pytest.mark.parametrize("name", PATHS)
def test_a_kill_never_loses_an_item(base, name):
    setup, run, still_there = PATHS[name]
    home = base("whole")
    setup(home)
    started = time.monotonic()
    assert not kill_during(run, home, 30), "the uninterrupted run did not end"
    length = time.monotonic() - started
    assert done_items(home) | still_there() == set(ITEMS), "the uninterrupted run"

    rng = random.Random(945)
    for i in range(ROUNDS):
        home = base(f"k{i}")
        setup(home)
        kill_during(run, home, rng.random() * length)
        lost = set(ITEMS) - done_items(home) - still_there()
        assert not lost, f"kill {i} lost {sorted(lost)}"


def test_a_kill_during_ledger_writes_keeps_what_was_recorded(base):
    home = base("whole")
    started = time.monotonic()
    assert not kill_during(forget, home, 30), "the uninterrupted run did not end"
    length = time.monotonic() - started
    assert forgotten() == set(ITEMS)

    rng = random.Random(945)
    for i in range(ROUNDS):
        home = base(f"k{i}")
        kill_during(forget, home, rng.random() * length)
        assert done_items(home) <= forgotten(), f"kill {i}"
