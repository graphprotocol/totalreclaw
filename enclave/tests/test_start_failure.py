"""A service that cannot start says one word at ``/healthz``, and nothing else."""

from __future__ import annotations

import contextlib
import os
import socket
import sqlite3
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from starlette.testclient import TestClient

from tests.fake_machine import FakeMachine, fake_machine
from tests.support import staging_env
from totalreclaw_enclave import __main__ as entry
from totalreclaw_enclave import machine, start_failure
from totalreclaw_enclave.attestation import attestor_for
from totalreclaw_enclave.db.migrations import MigrationError
from totalreclaw_enclave.sealing import SealOpenError, root_provider_for
from totalreclaw_enclave.service import service_app
from totalreclaw_enclave.settings import load_settings
from totalreclaw_enclave.start_failure import Word, word_for
from totalreclaw_enclave.subsystems import Subsystem
from totalreclaw_enclave.web import create_app

SECRET = "SENTINELVALUE"
WORDS = {"settings", "machine", "key service", "other key", "storage", "unknown"}


def test_the_list_of_words() -> None:
    assert {str(word) for word in Word} == WORDS


@pytest.mark.parametrize(
    ("error", "word"),
    [
        (sqlite3.DatabaseError(SECRET), "storage"),
        (PermissionError(13, SECRET), "storage"),
        (MigrationError(SECRET), "storage"),
        (SealOpenError(SECRET), "storage"),
        (RuntimeError(SECRET), "unknown"),
        (ExceptionGroup(SECRET, [RuntimeError(SECRET)]), "unknown"),
    ],
)
def test_the_word_of_an_error(error: Exception, word: str) -> None:
    assert word_for(error) == word


@pytest.fixture
def on_the_machine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, restore_logging: None
) -> Iterator[FakeMachine]:
    """The settings of staging, and a free port."""
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")  # set by conftest.py; the service refuses it
    for name, value in staging_env(tmp_path).items():
        monkeypatch.setenv(name, value)
    for name in ("ENCLAVE_COMPOSE_HASH", "ENCLAVE_OS_IMAGE_HASH"):
        monkeypatch.delenv(name)
    with socket.create_server(("127.0.0.1", 0)) as free:
        monkeypatch.setenv("ENCLAVE_PORT", str(free.getsockname()[1]))
    monkeypatch.setattr(start_failure, "SAID_FOR_S", 2.0)
    with fake_machine() as found:
        monkeypatch.setattr(machine, "SOCKET", found.path)
        yield found


class Started:
    """``main()`` in a thread, and what it ended with."""

    def __init__(self, port: int) -> None:
        self.url = f"http://127.0.0.1:{port}"
        self.ended: list[object] = []
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        try:
            self.ended.append(entry.main())
        except SystemExit as exc:
            self.ended.append(exc.code)

    def answer(self, path: str, method: str = "GET") -> httpx.Response:
        for _ in range(200):
            with contextlib.suppress(httpx.TransportError):
                return httpx.request(method, self.url + path)
            assert self._thread.is_alive(), f"ended with {self.ended} and said nothing"
            time.sleep(0.05)
        raise AssertionError("no answer")

    def end(self) -> object:
        self._thread.join(20)
        assert not self._thread.is_alive(), "it must end, so that the machine starts it again"
        return self.ended[0]


def _env(name: str, value: str) -> Callable[..., None]:
    return lambda _found, patch, _folder: patch.setenv(name, value)


def _wrong_info(found: FakeMachine, _patch: pytest.MonkeyPatch, _folder: Path) -> None:
    found.changed["Info"] = {"compose_hash": SECRET}


def _wrong_key(found: FakeMachine, _patch: pytest.MonkeyPatch, _folder: Path) -> None:
    found.changed["GetKey"] = {"key": SECRET}


def _other_key(found: FakeMachine, _patch: pytest.MonkeyPatch, _folder: Path) -> None:
    settings = load_settings(machine.with_identity(os.environ))
    with TestClient(service_app(settings, root_provider_for(settings), attestor_for(settings))):
        pass
    found.changed["GetKey"] = {"key": "ab" * 32}


def _damaged(_found: FakeMachine, _patch: pytest.MonkeyPatch, folder: Path) -> None:
    (folder / "staging.sqlite3").write_bytes(SECRET.encode() * 500)


def _bug(_found: FakeMachine, patch: pytest.MonkeyPatch, _folder: Path) -> None:
    @asynccontextmanager
    async def fails(*_args: Any) -> Any:
        raise RuntimeError(SECRET)
        yield

    def app(settings: Any, *_args: Any) -> Any:
        from totalreclaw_enclave.deps import build_deps

        part = Subsystem(name="bug", routes=lambda *_: (), lifespan=fails)
        sealer: Any = object()
        return create_app(settings, build_deps(settings, sealer=sealer), subsystems=(part,))

    patch.setattr(entry, "service_app", app)


@pytest.mark.parametrize(
    ("cause", "word", "code"),
    [
        (_env("ENCLAVE_PUBLIC_URL", f"http://{SECRET}"), "settings", 2),
        (_env("TOTALRECLAW_RECOVERY_PHRASE", SECRET), "settings", 2),
        (_wrong_info, "machine", 2),
        (_wrong_key, "key service", 3),
        (_other_key, "other key", 3),
        (_damaged, "storage", 3),
        (_bug, "unknown", 3),
    ],
)
def test_the_service_says_why_it_did_not_start(
    on_the_machine: FakeMachine,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    cause: Callable[..., None],
    word: str,
    code: int,
) -> None:
    cause(on_the_machine, monkeypatch, tmp_path)
    started = Started(int(os.environ["ENCLAVE_PORT"]))
    said = started.answer("/healthz")
    assert (said.status_code, said.json()) == (503, {"status": word})
    assert set(said.headers) == {"date", "content-length", "content-type", "cache-control"}
    assert said.headers["cache-control"] == "no-store"
    for method, path in (
        ("GET", "/"),
        ("POST", "/healthz"),
        ("POST", "/mcp"),
        ("GET", "/.well-known/totalreclaw-enclave.json"),
        ("GET", f"/connect/{SECRET}"),
    ):
        other = started.answer(path, method)
        assert (other.status_code, other.content) == (503, b"")
    assert started.end() == code


def test_a_healthy_service_ends_without_a_word(
    on_the_machine: FakeMachine, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(entry, "say_why", lambda *_a: pytest.fail("it did start"))

    def run(app: Any, **_kwargs: Any) -> None:
        with pytest.raises(KeyError), TestClient(app):
            raise KeyError
        raise SystemExit(3)

    monkeypatch.setattr(entry.uvicorn, "run", run)
    with pytest.raises(SystemExit):
        entry.main()


def test_on_a_developer_s_computer_it_ends_at_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, restore_logging: None
) -> None:
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")
    monkeypatch.setattr(entry, "say_why", lambda *_a: pytest.fail("no word in dev"))
    (tmp_path / "dev.sqlite3").write_bytes(SECRET.encode() * 500)
    monkeypatch.setenv("ENCLAVE_DB_PATH", str(tmp_path / "dev.sqlite3"))
    with pytest.raises(SystemExit) as ended:
        entry.main()
    assert ended.value.code == 3
    monkeypatch.setenv("ENCLAVE_LOG_LEVEL", "nothing")
    assert entry.main() == 2
