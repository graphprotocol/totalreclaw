"""#1065: a pairing during the start is not undone by the local migration.

Public BIP-39 test phrases; the network lookups are stubbed.
"""
from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import sys
import time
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


# --- second review of #1090 -------------------------------------------------


class _Client:
    def __init__(self, mnemonic=None, **_kw):
        self.mnemonic = mnemonic
        self.eoa_address = "0x" + ("11" if mnemonic == A else "22") * 20

    @classmethod
    def from_bundle(cls, bundle, **_kw):
        return MagicMock()


@pytest.fixture
def fake_client(monkeypatch):
    import totalreclaw.client

    monkeypatch.setattr(totalreclaw.client, "TotalReclaw", _Client)
    return totalreclaw.client


_HOLD = (
    "import sys, time\n"
    "from totalreclaw.credential_provider import credentials_lock\n"
    "with credentials_lock():\n"
    "    print('held', flush=True)\n"
    "    time.sleep(float(sys.argv[1]))\n"
)


def _other_process_holds_the_lock(seconds: float) -> subprocess.Popen:
    env = {**os.environ, "PYTHONPATH": str(Path(am.__file__).parents[2])}
    process = subprocess.Popen(
        [sys.executable, "-c", _HOLD, str(seconds)],
        stdout=subprocess.PIPE, text=True, env=env,
    )
    assert process.stdout.readline().strip() == "held"
    return process


def test_a_start_while_another_process_holds_the_lock_only_reads(
    creds, fake_client, monkeypatch,
):
    from totalreclaw import local_files
    from totalreclaw.agent.state import AgentState

    monkeypatch.setattr(local_files, "LOCK_TIMEOUT_S", 0.2)
    before = creds.stat().st_ino
    process = _other_process_holds_the_lock(20)
    try:
        state = AgentState()
    finally:
        process.kill()
        process.wait()

    assert state.get_client().mnemonic == A
    assert creds.stat().st_ino == before


def test_a_start_still_loads_when_the_lock_file_cannot_be_made(creds, fake_client):
    from totalreclaw.agent.state import AgentState

    (creds.parent / ".credentials.json.lock").mkdir()
    before = creds.stat().st_ino

    state = AgentState()

    assert state.get_client().mnemonic == A
    assert creds.stat().st_ino == before


@pytest.mark.parametrize("writer_takes_the_lock", [True, False])
def test_a_start_reloads_a_file_replaced_while_it_read(
    creds, monkeypatch, writer_takes_the_lock,
):
    """A writer the start does not wait for: the lock is busy, or it takes none."""
    import totalreclaw.client
    from totalreclaw import local_files
    from totalreclaw.agent.state import AgentState

    monkeypatch.setattr(local_files, "LOCK_TIMEOUT_S", 0.2)
    wrote = []

    class Client(_Client):
        def __init__(self, **kw):
            super().__init__(**kw)
            if not wrote:
                wrote.append(True)
                _pair_b(creds)

    monkeypatch.setattr(totalreclaw.client, "TotalReclaw", Client)
    process = _other_process_holds_the_lock(20) if writer_takes_the_lock else None
    try:
        state = AgentState()
    finally:
        if process:
            process.kill()
            process.wait()

    assert json.loads(creds.read_text()) == {"mnemonic": B}
    assert state.get_client().mnemonic == B


def test_the_sidecar_pairing_waits_for_another_process(creds, fake_client, monkeypatch):
    from totalreclaw.pair import completion_sidecar, registration, remote_client

    session = MagicMock(token="t" * 12, url="u", pin="p", expires_at="x")

    async def opened(**_kw):
        return session

    answers = []
    process = []

    async def upload(_session, complete_pairing, **_kw):
        process.append(_other_process_holds_the_lock(0.6))
        answers.append(await complete_pairing(B))
        return {"state": "error"}  # stop here

    async def registered(*_a, **_kw):
        return True

    monkeypatch.setattr(remote_client, "open_remote_pair_session", opened)
    monkeypatch.setattr(remote_client, "await_phrase_upload", upload)
    monkeypatch.setattr(registration, "register_vault", registered)

    asyncio.run(completion_sidecar._drive_full_pair_session(
        handshake_id="h1", mode=None, relay_url=None, replace=True,
    ))
    process[0].wait()

    assert answers[0]["state"] == "active"
    assert json.loads(creds.read_text()) == {"mnemonic": B}


def test_a_first_pairing_that_cannot_be_saved_is_not_active(
    creds, fake_client, monkeypatch,
):
    from totalreclaw import credential_provider
    from totalreclaw.agent.state import AgentState
    from totalreclaw.hermes import pair_tool_completion

    creds.unlink()
    state = AgentState()

    def full_disk(*_a, **_kw):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(credential_provider, "atomic_write_text", full_disk)

    result = pair_tool_completion.complete_pairing(B, MagicMock(), state)

    assert result.state == "error"
    assert not creds.exists()
    assert not state.is_configured()


def _migrate_and_be_killed(at: str) -> None:
    """SIGKILL in a second process: before the file is moved away, before the
    new one is put in place, and before the moved one becomes the backup."""
    script = (
        "import os, signal\n"
        "from totalreclaw.hermes import auto_migrate as am\n"
        "am._resolve_smart_account = lambda m, c: '0x' + 'cd' * 20\n"
        "am._register_vault = lambda m: True\n"
        "def die(*a, **k): os.kill(os.getpid(), signal.SIGKILL)\n"
        "real_replace, real_link = os.replace, os.link\n"
        "def replace(a, b): die() if str(b).endswith('.migrating') else real_replace(a, b)\n"
        "def link(a, b): die() if str(a).endswith(AT) else real_link(a, b)\n"
        + {
            "move": "os.replace = replace\n",
            "write": "AT = '.tmp'\nos.link = link\n",
            "backup": "AT = '.migrating'\nos.link = link\n",
        }[at]
        + "am.maybe_migrate()\n"
    )
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(am.__file__).parents[2]),
        "TOTALRECLAW_NO_KEYCHAIN": "1",
    }
    done = subprocess.run([sys.executable, "-c", script], env=env, timeout=60)
    assert done.returncode == -signal.SIGKILL


@pytest.mark.parametrize("step", ["move", "write", "backup"])
def test_a_killed_migration_is_undone_or_finished_at_the_next_start(
    creds, fake_client, monkeypatch, step,
):
    from totalreclaw.agent.state import AgentState

    monkeypatch.setenv("TOTALRECLAW_NO_KEYCHAIN", "1")
    _migrate_and_be_killed(step)

    state = AgentState()

    assert not (creds.parent / "credentials.json.migrating").exists()
    assert state.is_configured()
    if step == "backup":  # finished: the old phrase is in the backup
        backup = creds.parent / "credentials.json.bak"
        assert json.loads(backup.read_text()) == {"mnemonic": A}
    else:
        assert json.loads(creds.read_text()) == {"mnemonic": A}


def test_pairing_after_a_killed_migration_keeps_the_old_phrase(creds):
    """No start in between: the pairing finds no file, then B is migrated."""
    _migrate_and_be_killed("write")
    assert not creds.exists()
    atomic_write_text(creds, json.dumps({"mnemonic": B}))
    # The killed process left its lock; it counts as stale after 5 minutes.
    (creds.parent / ".migration.lock").unlink()

    assert am.maybe_migrate() is True

    kept = " ".join(p.read_text() for p in creds.parent.glob("credentials.json.bak*"))
    assert A in kept and B in kept


def test_a_file_system_without_hard_links_still_migrates(creds, monkeypatch):
    def no_links(*_a, **_kw):
        raise OSError(95, "Operation not supported")

    monkeypatch.setattr(os, "link", no_links)

    assert am.maybe_migrate() is True
    assert json.loads(creds.read_text())["version"] == 2
    assert json.loads((creds.parent / "credentials.json.bak").read_text()) == {"mnemonic": A}


def test_a_file_that_appears_while_the_migration_writes_stays(creds, monkeypatch):
    """A writer without the lock creates the file while it is moved away."""
    real = os.link

    def link(source, target):
        if str(source).endswith(".tmp"):
            atomic_write_text(creds, json.dumps({"mnemonic": B}))
        return real(source, target)

    monkeypatch.setattr(os, "link", link)

    assert am.maybe_migrate() is False
    assert json.loads(creds.read_text()) == {"mnemonic": B}
    assert json.loads((creds.parent / "credentials.json.bak").read_text()) == {"mnemonic": A}


def test_a_pairing_says_busy_only_after_its_wait(creds, fake_client, monkeypatch):
    from totalreclaw import credential_provider
    from totalreclaw.agent.state import AgentState
    from totalreclaw.hermes import pair_tool_completion

    assert credential_provider.PAIRING_LOCK_WAIT_S == 10.0
    monkeypatch.setattr(credential_provider, "PAIRING_LOCK_WAIT_S", 0.5)
    state = AgentState()
    process = _other_process_holds_the_lock(20)
    try:
        started = time.monotonic()
        result = pair_tool_completion.complete_pairing(B, MagicMock(), state)
    finally:
        process.kill()
        process.wait()

    assert result.state == "error"
    assert time.monotonic() - started >= 0.5
    assert json.loads(creds.read_text()) == {"mnemonic": A}


def test_a_pairing_that_does_not_read_back_is_not_active(creds, fake_client, monkeypatch):
    from totalreclaw import credential_provider
    from totalreclaw.agent.state import AgentState
    from totalreclaw.hermes import pair_tool_completion

    creds.unlink()
    state = AgentState()
    monkeypatch.setattr(credential_provider, "atomic_write_text", lambda *a, **k: True)

    result = pair_tool_completion.complete_pairing(B, MagicMock(), state)

    assert result.state == "error"
    assert not state.is_configured()


def test_an_existing_backup_is_kept_under_another_name(creds):
    older = {"mnemonic": B}
    (creds.parent / "credentials.json.bak").write_text(json.dumps(older))

    assert am.maybe_migrate() is True

    assert json.loads((creds.parent / "credentials.json.bak").read_text()) == {"mnemonic": A}
    kept = list(creds.parent.glob("credentials.json.bak.replaced-*"))
    assert [json.loads(p.read_text()) for p in kept] == [older]


def test_setup_leaves_another_accounts_file_alone_after_the_lookup(creds, monkeypatch):
    from totalreclaw.hermes import cli

    atomic_write_text(creds, json.dumps({"mnemonic": A}))
    monkeypatch.setattr(
        "totalreclaw.client._derive_smart_account_address", lambda m: _resolved(),
    )
    cli._try_eager_resolve_scope_address(creds, B, MagicMock())

    assert json.loads(creds.read_text()) == {"mnemonic": A}


def test_execute_is_refused_for_a_python_caller_too():
    from totalreclaw.crystals import recrystallize

    with pytest.raises(RuntimeError, match="1068"):
        asyncio.run(recrystallize.execute_recrystallize(MagicMock(), MagicMock()))


def test_a_start_keeps_the_file_when_there_is_nothing_to_change(creds, fake_client, monkeypatch):
    from totalreclaw.agent.state import AgentState

    monkeypatch.setenv("TOTALRECLAW_NO_KEYCHAIN", "1")
    creds.write_text(json.dumps({"mnemonic": A, "scope_address": "0x" + "ef" * 20}))
    before = (creds.read_bytes(), creds.stat().st_ino)

    AgentState()

    assert (creds.read_bytes(), creds.stat().st_ino) == before


@pytest.mark.parametrize("replaced", [False, True], ids=["unchanged", "replaced"])
def test_a_start_moves_the_phrase_to_the_keychain_only_in_the_file_it_read(
    creds, fake_client, monkeypatch, replaced,
):
    from totalreclaw import credentials_wrap
    from totalreclaw.agent.state import AgentState

    creds.write_text(json.dumps({"mnemonic": A, "scope_address": "s"}))

    def wrap(data, **_kw):
        if replaced:
            _pair_b(creds)  # a writer that takes no lock, at the last moment
        return {**data, "mnemonic": credentials_wrap.marker_for("0xabc")}

    monkeypatch.setattr(credentials_wrap, "wrap_credentials", wrap)

    AgentState()

    stored = json.loads(creds.read_text())
    if replaced:
        assert stored == {"mnemonic": B}
    else:
        assert stored == {
            "mnemonic": credentials_wrap.marker_for("0xabc"), "scope_address": "s",
        }


def test_the_phrase_variable_does_not_write_over_another_account(
    creds, fake_client, monkeypatch,
):
    from totalreclaw.agent.state import AgentState

    creds.write_text(json.dumps({"mnemonic": B}))
    monkeypatch.setenv("TOTALRECLAW_RECOVERY_PHRASE", A)

    state = AgentState()

    assert state.get_client().mnemonic == A
    assert json.loads(creds.read_text()) == {"mnemonic": B}


def test_an_empty_file_left_by_a_move_without_hard_links_is_replaced(creds):
    os.rename(creds, creds.parent / "credentials.json.migrating")
    creds.touch()
    moving = creds.parent / "credentials.json.migrating"

    am.finish_cut_short_migration(creds)

    # Just made: another program may be about to write it.
    assert creds.read_bytes() == b"" and moving.exists()

    os.utime(creds, (time.time() - 60,) * 2)
    am.finish_cut_short_migration(creds)

    assert json.loads(creds.read_text()) == {"mnemonic": A}
    assert not moving.exists()


def test_a_start_narrows_a_file_that_others_can_read(creds, fake_client, monkeypatch):
    from totalreclaw.agent.state import AgentState

    monkeypatch.setenv("TOTALRECLAW_NO_KEYCHAIN", "1")
    creds.chmod(0o644)
    before = (creds.read_bytes(), creds.stat().st_ino)

    AgentState()

    assert creds.stat().st_mode & 0o777 == 0o600
    assert (creds.read_bytes(), creds.stat().st_ino) == before


def test_a_lock_that_cannot_be_taken_is_named(creds, caplog):
    from totalreclaw.credential_provider import credentials_lock
    from totalreclaw.local_files import LockBusy

    lock = creds.parent / ".credentials.json.lock"
    lock.unlink(missing_ok=True)
    lock.mkdir()

    with pytest.raises(LockBusy, match=str(lock.resolve())):
        with credentials_lock(wait_s=0.1):
            pass
    assert str(lock.resolve()) in caplog.text
