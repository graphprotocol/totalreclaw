"""#1065: a pairing during the start is not undone by the local migration.

Public BIP-39 test phrases; the network lookups are stubbed.
"""
from __future__ import annotations

import json
import os
import threading
from pathlib import Path

from unittest.mock import MagicMock

import pytest

from totalreclaw.credential_provider import atomic_write_text
from totalreclaw.hermes import auto_migrate as am

A = "abandon " * 11 + "about"
B = "legal winner thank year wave sausage worth useful legal winner thank yellow"


@pytest.fixture
def creds(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("TOTALRECLAW_NO_AUTO_MIGRATE", raising=False)
    directory = tmp_path / ".totalreclaw"
    directory.mkdir(mode=0o700)
    path = directory / "credentials.json"
    atomic_write_text(path, json.dumps({"mnemonic": A}))
    monkeypatch.setattr(am, "_resolve_smart_account", lambda m, c: "0x" + "cd" * 20)
    monkeypatch.setattr(am, "_register_vault", lambda m: True)
    return path


def _pair_b(path: Path) -> None:
    """The steps a confirmed replace pairing takes."""
    kept = am.preserve_credentials_before_replace()
    atomic_write_text(path, json.dumps({"mnemonic": B}))
    am.finish_credentials_replace(kept)


def _phrases_on_disk(directory: Path) -> set:
    found = set()
    for p in directory.glob("credentials.json*"):
        if not p.name.endswith(".lock"):
            found.add(json.loads(p.read_text()).get("mnemonic"))
    return found


def test_a_pairing_during_the_lookups_is_kept(creds, monkeypatch):
    monkeypatch.setattr(am, "_register_vault", lambda m: _pair_b(creds) or True)

    assert am.maybe_migrate() is False
    assert json.loads(creds.read_text()) == {"mnemonic": B}
    assert {A, B} <= _phrases_on_disk(creds.parent)
    assert not (creds.parent / "credentials.json.bak").exists()


def test_migration_waits_for_a_pairing_that_is_writing(creds, monkeypatch):
    from totalreclaw.credential_provider import credentials_lock

    holding = threading.Event()

    def pairing():
        with credentials_lock():
            holding.set()
            threading.Event().wait(0.3)
            _pair_b(creds)

    thread = threading.Thread(target=pairing)

    def register(_m):
        thread.start()
        assert holding.wait(5)
        return True

    monkeypatch.setattr(am, "_register_vault", register)
    migrated = am.maybe_migrate()
    thread.join(5)

    assert migrated is False
    assert json.loads(creds.read_text()) == {"mnemonic": B}


def test_an_unchanged_file_is_still_migrated(creds):
    assert am.maybe_migrate() is True
    assert json.loads(creds.read_text())["version"] == 2
    assert json.loads((creds.parent / "credentials.json.bak").read_text()) == {"mnemonic": A}


def _write_b_under_the_lock(creds) -> threading.Thread:
    from totalreclaw.credential_provider import credentials_lock

    def write():
        with credentials_lock():
            _pair_b(creds)

    thread = threading.Thread(target=write)
    thread.start()
    thread.join(0.3)  # it waits here when the lock is held
    return thread


def test_pairing_completion_holds_the_lock_from_the_copy_to_the_write(creds):
    from totalreclaw.hermes import pair_tool_completion

    threads, waited = [], []

    class State:
        def configure(self, phrase, **_kw):
            threads.append(_write_b_under_the_lock(creds))
            waited.append(threads[0].is_alive())

        def get_client(self):
            return None

    pair_tool_completion.complete_pairing(A, MagicMock(), State())
    threads[0].join(5)

    assert waited == [True], "another writer got in during the pairing"


def test_a_start_does_not_write_the_old_phrase_over_a_pairing(creds, monkeypatch):
    """The start reads the file, builds a client and writes the file again."""
    import totalreclaw.client
    from totalreclaw.agent.state import AgentState

    threads = []

    class Client:
        eoa_address = "0x" + "11" * 20

        def __init__(self, **_kw):
            threads.append(_write_b_under_the_lock(creds))

    monkeypatch.setattr(totalreclaw.client, "TotalReclaw", Client)
    AgentState()
    threads[0].join(5)

    assert json.loads(creds.read_text()) == {"mnemonic": B}


def test_setup_writes_the_credentials_file_in_one_step(creds, monkeypatch):
    from totalreclaw.hermes import cli

    def refuse(self, *a, **k):
        assert not self.name.startswith("credentials.json"), "written in place"
        return real(self, *a, **k)

    real = Path.write_text
    monkeypatch.setattr(Path, "write_text", refuse)
    old = os.umask(0)
    try:
        cli._write_credentials(creds, B)
        monkeypatch.setattr(
            "totalreclaw.client._derive_smart_account_address",
            lambda m: _resolved(),
        )
        cli._try_eager_resolve_scope_address(creds, B, MagicMock())
    finally:
        os.umask(old)

    assert json.loads(creds.read_text()) == {"mnemonic": B, "scope_address": "0x" + "ef" * 20}
    assert creds.stat().st_mode & 0o777 == 0o600


async def _resolved():
    return "0x" + "ef" * 20
