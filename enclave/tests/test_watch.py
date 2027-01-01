"""An older copy of the database is noticed from outside, and gives nothing with a key per connection."""

from __future__ import annotations

import contextlib
import dataclasses
import http.client
import json
import re
import shutil
import threading
from pathlib import Path
from typing import Any

import pytest
from starlette.testclient import TestClient

from tests.connect_page import PHRASE_A
from tests.mcp_support import legacy_body, legacy_headers
from tests.memory_support import Host
from tests.test_connect import browser
from totalreclaw_enclave import operator_cli, watch
from totalreclaw_enclave.audit import KEEP_S
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.mcp.registry import ToolError
from totalreclaw_enclave.memory.sessions import NOT_CONNECTED
from totalreclaw_enclave.settings import Settings

SERVER = "https://enclave.example.test"


def fetch(http: TestClient) -> watch.Get:
    def get(url: str) -> tuple[int, bytes]:
        answer = http.get(url.removeprefix(SERVER))
        return answer.status_code, answer.content

    return get


def event(http: TestClient) -> None:
    deps = http.app.state.deps  # type: ignore[attr-defined]
    http.portal.call(deps.audit.record, "vault.test.event")  # type: ignore[union-attr]


def copy_of(settings: Settings, folder: Path) -> None:
    folder.mkdir()
    for file in settings.db_path.parent.glob(settings.db_path.name + "*"):
        shutil.copy(file, folder / file.name)


def put_back(settings: Settings, folder: Path) -> None:
    for file in settings.db_path.parent.glob(settings.db_path.name + "*"):
        file.unlink()
    for file in folder.iterdir():
        shutil.copy(file, settings.db_path.parent / file.name)


def test_an_older_copy_is_an_alarm(dev_settings: Settings, clock: FixedClock, tmp_path: Path) -> None:
    memory = tmp_path / "watch" / "watch.json"
    with browser(dev_settings, clock) as http:
        event(http)
    copy_of(dev_settings, tmp_path / "copy")
    with browser(dev_settings, clock) as http:
        event(http)
        assert watch.look(SERVER, memory, fetch(http))[0] == watch.OK
        assert memory.stat().st_mode & 0o777 == 0o600
        assert watch.look(SERVER, memory, fetch(http))[0] == watch.OK
    known = memory.read_text()
    put_back(dev_settings, tmp_path / "copy")
    with browser(dev_settings, clock) as http:
        assert watch.look(SERVER, memory, fetch(http))[0] == watch.ALARM
        for _ in range(20):  # it counts past the number seen before, with other marks
            event(http)
        assert watch.look(SERVER, memory, fetch(http))[0] == watch.ALARM
    assert memory.read_text() == known


@pytest.mark.parametrize(
    "status, body, result",
    [
        (404, b"", watch.ALARM),
        (200, b'{"status": "ok"}', watch.ALARM),
        (200, b"<html>", watch.ALARM),
        (302, b"", watch.ALARM),
        (502, b"", watch.CANNOT_LOOK),
        (429, b"", watch.CANNOT_LOOK),
    ],
)
def test_what_an_answer_means(tmp_path: Path, status: int, body: bytes, result: int) -> None:
    assert watch.look(SERVER, tmp_path / "watch.json", lambda url: (status, body))[0] == result


def test_no_answer_is_not_an_alarm(tmp_path: Path) -> None:
    def gone(url: str) -> tuple[int, bytes]:
        raise ConnectionRefusedError

    assert watch.look(SERVER, tmp_path / "watch.json", gone)[0] == watch.CANNOT_LOOK


def test_old_marks_go_but_the_newest_stays(dev_settings: Settings, clock: FixedClock) -> None:
    with browser(dev_settings, clock) as http:
        event(http)
        newest = http.get(watch.STATE_PATH).json()["number"]
        clock.advance(KEEP_S + 1)
        deps = http.app.state.deps  # type: ignore[attr-defined]
        http.portal.call(deps.audit.prune)  # type: ignore[union-attr]
        answer = http.get(watch.STATE_PATH, params={"at": str(newest)}).json()
        assert answer["number"] == newest and answer["at"]["mark"] == answer["mark"]
        assert http.get(watch.STATE_PATH, params={"at": "1"}).json()["at"]["mark"] is None


def test_the_operator_notes_each_order(tmp_path: Path) -> None:
    orders = tmp_path / "orders" / "orders.jsonl"
    for action in ("stop", "erase"):
        operator_cli.note_order(orders, SERVER, action, "0x" + "AB" * 20, 0)
    lines = [json.loads(line) for line in orders.read_text().splitlines()]
    assert [line["action"] for line in lines] == ["stop", "erase"]
    assert lines[0]["account"] == "0x" + "ab" * 20
    assert orders.stat().st_mode & 0o777 == 0o600


def test_with_a_key_per_connection_the_owners_key_serves_nobody(
    dev_settings: Settings, clock: FixedClock, relay: Any
) -> None:
    before = dataclasses.replace(dev_settings, allow_owner_eoa=True, relay_url=relay.url)
    with browser(before, clock) as http:
        old = Host(http, PHRASE_A)
        old.save("User lives in Lisbon")
    sent = len(relay.world.ops)
    with browser(dataclasses.replace(before, session_keys=True), clock) as http:
        body = legacy_body("tools/call", {"name": "totalreclaw_status", "arguments": {}})
        assert http.post("/mcp", json=body, headers=legacy_headers(old.token)).status_code == 401
    assert len(relay.world.ops) == sent


def test_a_session_is_not_started_with_the_owners_key(
    server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Also when the row of the vault passes: the key itself is refused."""
    Host(server, PHRASE_A).save("User lives in Lisbon")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    (vault_id,) = sessions._open
    sealed = server.portal.call(sessions._sealed, vault_id)  # type: ignore[union-attr]
    server.portal.call(sessions.close)  # type: ignore[union-attr]

    async def passes(_vault_id: str) -> bytes:
        return bytes(sealed)

    monkeypatch.setattr(sessions, "_sealed", passes)
    monkeypatch.setattr(sessions, "_settings", dataclasses.replace(sessions._settings, session_keys=True))
    with pytest.raises(ToolError, match=re.escape(NOT_CONNECTED)):
        server.portal.call(sessions._start, vault_id)  # type: ignore[union-attr]


def test_orders_older_than_the_audit_log_go_but_not_a_stop(tmp_path: Path) -> None:
    orders = tmp_path / "orders.jsonl"

    def note(action: str, who: str, at: float, done: bool = True) -> None:
        operator_cli.note_order(orders, SERVER, action, "0x" + who * 20, at, done=done)

    def left() -> list[tuple[str, str]]:
        lines = [json.loads(line) for line in orders.read_text().splitlines()]
        return [(line["action"], line["account"][2:4]) for line in lines]

    note("stop", "11", 1_000)
    note("stop", "22", 1_000)
    note("resume", "22", 1_001)
    note("stop", "55", 1_000)
    note("resume", "55", 1_001, done=False)  # refused: lifts nothing
    note("erase", "33", 1_000 + KEEP_S)
    assert len(left()) == 6
    note("uninvite", "44", 1_002 + KEEP_S)
    assert left() == [("stop", "11"), ("stop", "55"), ("erase", "33"), ("uninvite", "44")]
    note("erase", "11", 1_003 + KEEP_S)
    assert ("stop", "11") not in left()


def test_a_second_look_waits_for_the_first(tmp_path: Path) -> None:
    memory = tmp_path / "watch.json"
    asked, release = threading.Event(), threading.Event()

    def answer(number: int) -> tuple[int, bytes]:
        at = {"number": 4, "mark": "m4"}
        return 200, json.dumps({"number": number, "mark": f"m{number}", "at": at}).encode()

    def slow(url: str) -> tuple[int, bytes]:
        asked.set()
        release.wait(5)
        return answer(4)

    first = threading.Thread(target=watch.look, args=(SERVER, memory, slow))
    first.start()
    assert asked.wait(5)
    second = threading.Thread(target=watch.look, args=(SERVER, memory, lambda url: answer(5)))
    second.start()
    second.join(0.2)
    assert second.is_alive()
    release.set()
    first.join(5)
    second.join(5)
    assert json.loads(memory.read_text())[SERVER]["number"] == 5


def test_an_answer_that_is_not_http_is_not_a_crash(tmp_path: Path) -> None:
    def garbled(url: str) -> tuple[int, bytes]:
        raise http.client.BadStatusLine("x")

    assert watch.look(SERVER, tmp_path / "watch.json", garbled)[0] == watch.CANNOT_LOOK


def test_the_fifth_miss_in_a_row_is_an_alarm(tmp_path: Path) -> None:
    memory = tmp_path / "watch.json"

    def gone(url: str) -> tuple[int, bytes]:
        raise ConnectionRefusedError

    def there(url: str) -> tuple[int, bytes]:
        at = {"number": 4, "mark": "m4"}
        return 200, json.dumps({"number": 4, "mark": "m4", "at": at}).encode()

    def looks(fetch: watch.Get, times: int) -> list[int]:
        return [watch.look(SERVER, memory, fetch)[0] for _ in range(times)]

    row = [watch.CANNOT_LOOK] * 4 + [watch.ALARM] * 2
    assert looks(gone, 6) == row
    assert looks(there, 1) == [watch.OK]
    assert looks(gone, 6) == row
    assert json.loads(memory.read_text())[SERVER]["number"] == 4  # the number is not lost


@pytest.mark.parametrize(
    "action, refusal, done",
    [
        ("stop", None, True),
        ("resume", "refused (403): no", False),
        ("erase", 'refused (404): {"error": "unknown_account"}', True),
        ("resume", 'refused (404): {"error": "unknown_account"}', False),
    ],
)
def test_the_command_notes_what_was_done(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, action: str, refusal: str | None, done: bool
) -> None:
    def send(*_args: Any) -> dict[str, Any]:
        if refusal:
            raise SystemExit(refusal)
        return {}

    orders = tmp_path / "orders.jsonl"
    monkeypatch.setattr(operator_cli, "send", send)
    monkeypatch.setattr(operator_cli.getpass, "getpass", lambda _prompt: "11" * 32)
    monkeypatch.setattr(watch, "look", lambda *_args: (watch.OK, "ok"))
    monkeypatch.setattr("sys.argv", ["cli", SERVER, action, "0x" + "11" * 20, "--orders-file", str(orders)])
    with pytest.raises(SystemExit) if refusal else contextlib.nullcontext():
        operator_cli.main()
    lines = [json.loads(line) for line in orders.read_text().splitlines()]
    assert [line.get("done", False) for line in lines] == ([False, True] if done else [False])
