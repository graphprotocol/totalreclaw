"""An older copy of the database is noticed from outside, and gives nothing with a key per connection."""

from __future__ import annotations

import dataclasses
import json
import shutil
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


def test_orders_older_than_the_audit_log_go(tmp_path: Path) -> None:
    orders = tmp_path / "orders.jsonl"
    operator_cli.note_order(orders, SERVER, "stop", "0x" + "11" * 20, 1_000)
    operator_cli.note_order(orders, SERVER, "erase", "0x" + "22" * 20, 1_000 + KEEP_S)
    assert len(orders.read_text().splitlines()) == 2
    operator_cli.note_order(orders, SERVER, "uninvite", "0x" + "33" * 20, 1_001 + KEEP_S)
    assert [json.loads(line)["action"] for line in orders.read_text().splitlines()] == ["erase", "uninvite"]
