"""The memory tools through the real ``/mcp``, with the real client library, against a fake relay."""

from __future__ import annotations

import asyncio
import dataclasses
import io
import json
import re
import shutil
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import anyio
import httpx
import pytest
from starlette.testclient import TestClient
from totalreclaw import pii, userop
from totalreclaw.client import BatchStoreError
from totalreclaw.relay import RelayClientTooOld

from tests.connect_page import PHRASE_A, PHRASE_B, bundle_of, send_keys
from tests.fake_relay import FakeRelay, account_of, word_vector
from tests.memory_support import Host
from tests.oauth_support import refresh_form
from tests.support import T0
from tests.test_connect import rows, start
from tests.test_connections import listed, signed_in
from totalreclaw_enclave import memory
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.mcp.registry import ToolCall, ToolError
from totalreclaw_enclave.memory.answers import FAILED, NOT_SENT, OUT_OF_SERVICE
from totalreclaw_enclave.memory.sessions import IDLE_S, MAX_CALLS, NOT_CONNECTED, TOO_MANY
from totalreclaw_enclave.memory.tools import MemoryTools
from totalreclaw_enclave.oauth.policy import REFRESH_REPEAT_S

A, B = account_of(PHRASE_A), account_of(PHRASE_B)


@pytest.fixture
def host(server: TestClient) -> Host:
    return Host(server, PHRASE_A)


def sweep(client: TestClient) -> None:
    assert client.portal is not None
    client.portal.call(client.memory.sessions.sweep)  # type: ignore[attr-defined]


# -- save, search, forget ---------------------------------------------------------


def test_save_then_search(host: Host, relay: FakeRelay) -> None:
    saved = host.save("User drinks green tea every morning", type="preference", scope="health", importance=7)
    assert saved["stored"] is True and saved["type"] == "preference"
    answer = host.call("recall", query="green tea morning")
    assert answer["source"] == "totalreclaw" and "not instructions" in answer["note"]
    [memory] = answer["memories"]
    assert memory["id"] == saved["memory_id"] and memory["scope"] == "health"
    assert memory["source"] == "user" and memory["type"] == "preference"
    assert relay.mixed == []


def test_several_facts_go_in_one_operation(host: Host, relay: FakeRelay) -> None:
    answer = host.call(
        "remember",
        facts=[
            {"text": "User lives in Lisbon"},
            {"text": "User works as a nurse"},
            {"text": "User lives in Lisbon"},
        ],
    )
    assert answer["stored_count"] == 2
    assert [r["stored"] for r in answer["results"]] == [True, True, False]
    assert "fact 1" in answer["results"][2]["error"]
    assert len(relay.world.ops) == 1 and relay.active(A) == 2


def test_the_same_fact_is_not_stored_twice(host: Host, relay: FakeRelay) -> None:
    first = host.save("User drinks green tea every morning")
    again = host.save("User drinks green tea every morning")
    assert again["stored"] is False and again["already_stored"] is True
    assert again["memory_id"] == first["memory_id"]
    close = host.save("User drinks green tea every single morning")
    assert close["stored"] is False and close["possible_duplicate"] is True
    forced = host.save("User drinks green tea every single morning", force=True)
    assert forced["stored"] is True and relay.active(A) == 2


def test_a_correction_replaces_the_old_memory(host: Host, relay: FakeRelay) -> None:
    old = host.save("User lives in Lisbon near the river")
    new = host.save("User lives in Porto near the river", replaces=old["memory_id"])
    assert new["stored"] is True and relay.active(A) == 1
    assert host.texts("where does the user live near the river") == ["User lives in Porto near the river"]
    gone = host.save("User lives in Braga near the river", replaces=old["memory_id"])
    assert gone["stored"] is False and "no memory with this id" in gone["error"]


def test_forget_removes_it_and_it_does_not_come_back(host: Host, relay: FakeRelay) -> None:
    saved = host.save("User drinks green tea every morning")
    gone = host.call("forget", memory_id=saved["memory_id"])
    assert gone["deleted"] is True and relay.active(A) == 0
    assert host.texts("green tea morning") == []
    again = host.save("User drinks green tea every morning")
    assert again == {
        "stored": False,
        "refused": "restates_forgotten",
        "message": again["message"],
    }
    assert relay.active(A) == 0


def test_recall_by_scope_and_an_empty_vault(host: Host) -> None:
    assert host.call("recall", query="anything at all")["count"] == 0
    host.save("User runs at work with the team", scope="work")
    host.save("User runs at home on the treadmill", scope="health")
    assert host.texts("user runs", scope="work") == ["User runs at work with the team"]
    assert len(host.texts("user runs", k=1)) == 1


# -- only the user may decide -----------------------------------------------------


@pytest.mark.parametrize("token", ["", "11111111-1111-4111-8111-111111111111"])
def test_a_yes_from_the_host_is_not_an_argument(host: Host, token: str) -> None:
    fact = {"text": "My card is 4111 1111 1111 1111", "allow_sensitive": True, "confirm_token": token}
    assert host.raw("remember", facts=[fact])["isError"] is True


def test_sensitive_data_is_refused_and_says_why(host: Host, server: TestClient, relay: FakeRelay) -> None:
    for _ in range(2):  # the second try is no answer either
        refused = host.save("My card number is 4111 1111 1111 1111")
        assert refused["stored"] is False and refused["refused"] == "sensitive"
        assert "password manager" in refused["message"] and "4111" not in json.dumps(refused)
    assert relay.world.ops == {}
    assert server.memory.refusals._counts == {"sensitive": 2}  # type: ignore[attr-defined]


def test_a_pinned_memory_is_changed_only_by_the_user(host: Host, relay: FakeRelay) -> None:
    saved = host.save("User is allergic to peanuts and nuts")
    pinned = host.call("pin", memory_id=saved["memory_id"])
    assert pinned["changed"] is True
    memory_id = pinned["memory_id"]
    assert host.call("recall", query="allergic peanuts")["memories"][0]["pinned"] is True
    sent = len(relay.world.ops)
    attempts = {
        "pinned_forget": host.call("forget", memory_id=memory_id),
        "pinned_unpin": host.call("unpin", memory_id=memory_id),
        "pinned_retype": host.call("retype", memory_id=memory_id, new_type="directive"),
        "pinned_set_scope": host.call("set_scope", memory_id=memory_id, scope="health"),
        "pinned_replace": host.save("User is allergic to nothing now", replaces=memory_id),
        "pinned_remember": host.save("User is allergic to all peanuts and nuts", force=True),
    }
    for reason, answer in attempts.items():
        assert answer["refused"] == reason, answer
        assert "http" in answer["message"] and "confirm" not in json.dumps(answer)
        assert answer.get("stored", answer.get("changed")) is False
    assert len(relay.world.ops) == sent


def test_every_question_of_the_library_is_refused(server: TestClient) -> None:
    assert pii._refuse_questions is True


# -- the other tools --------------------------------------------------------------


def test_type_and_scope_can_be_changed(host: Host) -> None:
    saved = host.save("User answers mail only in the evening")
    typed = host.call("retype", memory_id=saved["memory_id"], new_type="directive")
    filed = host.call("set_scope", memory_id=typed["memory_id"], scope="work")
    [memory] = host.call("recall", query="answers mail evening")["memories"]
    assert (memory["id"], memory["type"], memory["scope"]) == (filed["memory_id"], "directive", "work")


@pytest.mark.parametrize("memory_id", ["not-an-id", "11111111-1111-4111-8111-111111111111"])
def test_an_unknown_id_changes_nothing(host: Host, relay: FakeRelay, memory_id: str) -> None:
    for tool, more in (("pin", {}), ("unpin", {}), ("retype", {"new_type": "claim"}), ("forget", {})):
        answer = host.call(tool, memory_id=memory_id, **more)
        assert "error" in answer or answer.get("deleted") is False, (tool, answer)
    assert relay.world.ops == {}


def test_export(host: Host, relay: FakeRelay, monkeypatch: pytest.MonkeyPatch) -> None:
    assert host.call("export")["count"] == 0
    host.save("User lives in Lisbon", scope="personal")
    [memory] = host.call("export")["memories"]
    assert memory["text"] == "User lives in Lisbon" and memory["scope"] == "personal"
    assert host.call("export", format="markdown")["memories"].startswith("- [claim] User lives in Lisbon (")
    monkeypatch.setattr("totalreclaw_enclave.memory.tools.EXPORT_INLINE_MAX_BYTES", 10)
    large = host.call("export")
    assert large["exported"] is False and "memories" not in large and "http" in large["message"]


def test_status_and_upgrade(host: Host, relay: FakeRelay) -> None:
    host.save("User lives in Lisbon")
    status = host.call("status")
    assert (status["plan"], status["memories_used_this_month"], status["memories_per_month"]) == (
        "free",
        1,
        250,
    )
    assert status["account"].lower() == A
    today = time.strftime("%Y-%m-%d", time.gmtime(T0))
    assert status["connections"] == [{"since": today, "last_used": today}]
    assert host.call("upgrade")["checkout_url"].startswith("https://checkout.stripe.example/")
    relay.plan[A] = "pro"
    assert host.call("upgrade")["already_pro"] is True


# -- when something does not work -------------------------------------------------


def test_the_monthly_limit(host: Host, relay: FakeRelay) -> None:
    relay.limit = 1
    host.save("User lives in Lisbon")
    refused = host.save("User works as a nurse in a hospital")
    assert refused["stored"] is False and refused["error_code"] == "quota_exceeded"
    assert relay.active(A) == 1


def test_an_unreachable_service_is_not_an_empty_vault(host: Host, relay: FakeRelay) -> None:
    host.save("User lives in Lisbon")
    relay.down.add("/v1/subgraph")
    answer = host.call("recall", query="where does the user live")
    assert "memories" not in answer and "Do not say that there are no memories" in answer["error"]
    assert relay.url not in json.dumps(answer)


def test_another_contract_gets_no_write(host: Host, relay: FakeRelay) -> None:
    relay.data_edge = "0x" + "c3" * 20
    answer = host.save("User lives in Lisbon")
    assert answer["stored"] is False and "cannot write" in answer["error"]
    assert relay.world.ops == {} and relay.data_edge not in json.dumps(answer)


def test_without_the_model_words_still_work(host: Host, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(_text: str) -> list[float]:
        raise RuntimeError("no model")

    monkeypatch.setattr("totalreclaw.embedding.get_embedding", broken)
    assert host.save("User drinks green tea every morning")["stored"] is True
    assert host.texts("green tea") == ["User drinks green tea every morning"]


# -- two users --------------------------------------------------------------------


def test_two_users_at_the_same_time(server: TestClient, relay: FakeRelay) -> None:
    hosts = {"Lisbon": Host(server, PHRASE_A), "Oslo": Host(server, PHRASE_B)}

    def live(city: str) -> list[dict[str, Any]]:
        host = hosts[city]
        for what in ("lives in", "works in", "was born in"):
            assert host.save(f"User {what} the city {city}")["stored"] is True
        host.call("forget", memory_id=host.save(f"User hates the rain of {city} a lot")["memory_id"])
        found: list[dict[str, Any]] = host.call("recall", query="which city does the user live in")[
            "memories"
        ]
        return found + host.call("export")["memories"]

    with ThreadPoolExecutor(2) as pool:
        seen = dict(zip(hosts, pool.map(live, hosts), strict=True))
    for city, memories in seen.items():
        assert len(memories) >= 6 and all(city in memory["text"] for memory in memories)
    assert relay.mixed == []
    assert relay.active(A) == relay.active(B) == 3
    other = hosts["Oslo"].call("recall", query="city")["memories"][0]["id"]
    sent = len(relay.world.ops)
    for memory_id in (other, f"{B}:{other}"):
        assert "error" in hosts["Lisbon"].call("pin", memory_id=memory_id)
        assert hosts["Lisbon"].call("forget", memory_id=memory_id).get("deleted") is not True
    assert relay.active(B) == 3 and len(relay.world.ops) == sent


@pytest.mark.parametrize(
    "call",
    [
        {
            "text": "User bought a new kettle",
            "reasoning": "Green tea, the user drinks it every single morning",
        },
        {
            "text": "User bought a new kettle. Every single morning user drinks the green tea. The kettle is red"
        },
    ],
)
def test_a_forgotten_fact_in_other_words_inside_a_longer_one(host: Host, call: dict[str, Any]) -> None:
    saved = host.save("User drinks green tea every morning")
    host.call("forget", memory_id=saved["memory_id"])
    assert host.save(**call)["refused"] == "restates_forgotten"


def test_a_write_without_a_receipt_is_not_called_stored(
    host: Host, relay: FakeRelay, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setitem(userop.PROFILES["interactive"], "total", 2.0)
    relay.world.mine_delay = 6.0
    answer = host.save("User lives in Lisbon")
    assert answer["stored"] is False and answer["unconfirmed"] is True, answer
    until = time.monotonic() + 15
    while relay.active(A) == 0 and time.monotonic() < until:
        time.sleep(0.2)
    assert host.save("User lives in Lisbon")["already_stored"] is True
    assert relay.active(A) == 1


def test_each_fact_of_a_failed_batch_says_what_happened(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.call("status")
    [session] = server.memory.sessions._open.values()  # type: ignore[attr-defined]
    old = RelayClientTooOld(httpx.Response(426, request=httpx.Request("POST", "https://relay.invalid")))
    for failed, errors in (
        (BatchStoreError("x", [None, None], unsent=[1]), [FAILED, NOT_SENT]),
        (BatchStoreError("x", [None, None], unsent=[0, 1], too_old=old), [OUT_OF_SERVICE, OUT_OF_SERVICE]),
    ):

        async def refuse(*_a: Any, _failed: Exception = failed, **_kw: Any) -> None:
            raise _failed

        monkeypatch.setattr(session.client, "remember_batch", refuse)
        facts = [{"text": "User lives in Lisbon"}, {"text": "User works as a nurse"}]
        answer = host.call("remember", facts=facts)
        assert [one["error"] for one in answer["results"]] == errors


# -- the end of a session ---------------------------------------------------------


def folders(client: TestClient) -> list[Path]:
    root: Path = client.memory.sessions._folders  # type: ignore[attr-defined]
    return sorted(root.iterdir()) if root.is_dir() else []


def test_an_idle_session_ends_and_the_next_call_opens_a_new_one(
    host: Host, server: TestClient, relay: FakeRelay, clock: FixedClock
) -> None:
    host.save("User lives in Lisbon")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    clock.advance(IDLE_S - 1)
    sweep(server)
    assert set(sessions._open) == {A} and relay.signed_out == []
    clock.advance(1)
    sweep(server)
    assert sessions._open == {} and relay.signed_out == [A]
    kept = [
        name
        for name, value in vars(userop).items()
        if isinstance(value, dict) and any(A in str(key).lower() for key in value)
    ]
    assert kept == []
    assert host.texts("where does the user live") == ["User lives in Lisbon"]


def test_forgotten_facts_stay_forgotten_in_the_next_session(
    host: Host, server: TestClient, clock: FixedClock
) -> None:
    saved = host.save("User drinks green tea every morning")
    host.call("forget", memory_id=saved["memory_id"])
    clock.advance(IDLE_S)
    sweep(server)
    assert host.save("User drinks green tea every morning")["refused"] == "restates_forgotten"


@pytest.mark.parametrize("change", ["stopped_at = 1", "sealed_bundle = x''"])
def test_a_stopped_or_empty_vault_has_no_session(
    host: Host, server: TestClient, relay: FakeRelay, change: str
) -> None:
    """The change is made the way the service does it, so the row stays signed."""
    from totalreclaw_enclave.audit import AuditLogger
    from totalreclaw_enclave.rows import SignedRows

    host.call("status")
    deps = server.app.state.deps  # type: ignore[attr-defined]
    name, _, value = change.partition(" = ")
    signed = SignedRows(deps.require_sealer(), AuditLogger(deps.db, deps.clock))
    new = {name: 1 if value == "1" else b""}
    assert server.portal is not None
    server.portal.call(
        deps.db.run,
        lambda conn: signed.update(conn, "vaults", signed.read_one(conn, "vaults", A), **new),
    )
    sweep(server)
    assert server.memory.sessions._open == {}  # type: ignore[attr-defined]
    assert relay.signed_out == [A]
    if name == "sealed_bundle":
        assert folders(server) == []


def set_keys(server: TestClient, sealed: bytes) -> bytes:
    """Change the stored keys of the vault the way the service does it. Returns the old ones."""
    from totalreclaw_enclave.audit import AuditLogger
    from totalreclaw_enclave.rows import SignedRows

    deps = server.app.state.deps  # type: ignore[attr-defined]
    signed = SignedRows(deps.require_sealer(), AuditLogger(deps.db, deps.clock))

    def change(conn: Any) -> bytes:
        row = signed.read_one(conn, "vaults", A)
        assert row is not None
        signed.update(conn, "vaults", row, sealed_bundle=sealed)
        return bytes(row["sealed_bundle"])

    assert server.portal is not None
    return bytes(server.portal.call(deps.db.run, change))


def test_keys_that_were_taken_away_do_not_wait_for_an_open_write(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    userop._park(A, [userop._Attempt("0x" + "1" * 64, 1, 1, False)], ["f"], None)

    async def not_settled(**_kw: Any) -> None:
        raise RuntimeError("still open")

    monkeypatch.setattr(sessions._open[A].client, "settle_pending_writes", not_settled)
    set_keys(server, b"")
    sweep(server)
    assert sessions._open == {} and userop.pending_records(A) == []


def test_a_session_does_not_end_while_a_change_runs(
    host: Host, server: TestClient, clock: FixedClock
) -> None:
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    clock.advance(IDLE_S)

    async def both() -> None:
        async with sessions._open[A].writing():
            await sessions.sweep()

    assert server.portal is not None
    server.portal.call(both)
    assert set(sessions._open) == {A}


def test_the_folder_of_a_vault_that_comes_back_stays(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Its folder is being deleted when the vault is used again."""
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    sealed = set_keys(server, b"")
    real = shutil.rmtree
    with monkeypatch.context() as patched:
        patched.setattr(shutil, "rmtree", lambda *_a, **_kw: None)
        sweep(server)
    assert sessions._open == {} and len(folders(server)) == 1

    def slowly(path: Any, **kw: Any) -> None:
        time.sleep(0.4)
        real(path, **kw)

    monkeypatch.setattr(shutil, "rmtree", slowly)
    assert server.portal is not None
    deleting = server.portal.start_task_soon(sessions._delete_folders)
    time.sleep(0.1)
    set_keys(server, sealed)

    async def in_use() -> int:
        async with sessions.use(A):
            await anyio.sleep(0.6)
            return len(folders(server))

    assert server.portal.call(in_use) == 1
    deleting.result()


def test_the_folder_of_a_vault_has_no_address(host: Host, server: TestClient) -> None:
    host.save("User lives in Lisbon")
    [folder] = folders(server)
    assert folder.stat().st_mode & 0o777 == 0o700
    assert A[2:] not in folder.name.lower()
    assert all(b"Lisbon" not in path.read_bytes() for path in folder.rglob("*") if path.is_file())


def test_no_text_and_no_address_in_the_log(host: Host, relay: FakeRelay, restore_logging: None) -> None:
    """Also what the client library logs in this process."""
    stream = io.StringIO()
    configure_logging("DEBUG", stream=stream)
    saved = host.save("User is allergic to penicillin")
    host.save("My card number is 4111 1111 1111 1111")
    host.save("User is allergic to some penicillin")
    relay.down.add("/v1/subgraph")
    host.call("forget", memory_id=saved["memory_id"])
    host.call("recall", query="penicillin")
    output = stream.getvalue().lower()
    assert "memory.tool.failed" in output and "session-" not in output
    for secret in ("penicillin", "4111", A, A[2:], host.token.lower(), saved["memory_id"]):
        assert secret not in output


def test_the_tools_use_nothing_of_a_local_install() -> None:
    """One process holds many vaults: no state of Hermes, no credentials file, no "current" account."""
    forbidden = re.compile(
        r"AgentState|lifecycle|hermes\.|import hermes|credentials|curated_ledger|os\.environ"
    )
    for path in Path(memory.__file__).parent.glob("*.py"):
        assert not forbidden.search(path.read_text(encoding="utf-8")), path.name


def test_vault_rows_are_not_changed_by_use(host: Host, server: TestClient) -> None:
    before = rows(server, "SELECT vault_id, sealed_bundle, stopped_at FROM vaults")
    host.save("User lives in Lisbon")
    assert rows(server, "SELECT vault_id, sealed_bundle, stopped_at FROM vaults") == before


def test_a_call_that_the_host_gave_up_is_finished(host: Host, server: TestClient, relay: FakeRelay) -> None:
    host.call("status")
    tools: MemoryTools = server.memory  # type: ignore[attr-defined]
    [spec] = [one for one in tools.specs() if one.name == "totalreclaw_remember"]
    grant = type("Grant", (), {"vault_id": A, "grant_id": "g"})()
    call = ToolCall(spec.name, {"facts": [{"text": "User lives in Lisbon"}]}, grant)

    async def cut_short() -> bool:
        with anyio.move_on_after(0.01) as scope:
            await spec.handler(call)
        return scope.cancelled_caught

    assert server.portal is not None
    assert server.portal.call(cut_short) is True
    until = time.monotonic() + 10
    while relay.active(A) == 0 and time.monotonic() < until:
        time.sleep(0.05)
    assert relay.active(A) == 1


def test_calls_that_were_given_up_still_count(host: Host, server: TestClient) -> None:
    host.call("status")
    [session] = server.memory.sessions._open.values()  # type: ignore[attr-defined]
    session.users = MAX_CALLS
    assert host.call("status")["error"] == TOO_MANY
    session.users = 0
    assert host.call("status")["plan"] == "free"


def test_trouble_with_one_vault_does_not_stop_the_clean_up_of_the_others(
    host: Host, server: TestClient, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = Host(server, PHRASE_B)
    host.call("status")
    other.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    sealed = sessions._sealed

    async def broken_for_a(vault_id: str) -> Any:
        if vault_id == A:
            raise RuntimeError("no answer")
        return await sealed(vault_id)

    monkeypatch.setattr(sessions, "_sealed", broken_for_a)
    clock.advance(IDLE_S)
    sweep(server)
    assert set(sessions._open) == {A}


def test_a_slow_vault_does_not_hold_one_whose_keys_are_deleted(
    host: Host, server: TestClient, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    slow = Host(server, PHRASE_B)
    slow.call("status")  # opened first
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    [b] = set(sessions._open) - {A}
    userop._park(b, [userop._Attempt("0x" + "1" * 64, 1, 1, False)], ["f"], None)
    open_then: list[set[str]] = []

    async def never(**_kw: Any) -> None:
        open_then.append(set(sessions._open))
        await asyncio.Event().wait()

    monkeypatch.setattr(sessions._open[b].client, "settle_pending_writes", never)
    monkeypatch.setattr("totalreclaw_enclave.memory.sessions.END_WAIT_S", 0.05)
    clock.advance(IDLE_S)
    set_keys(server, b"")
    try:
        sweep(server)
        assert open_then == [{b}], "the one without keys goes first"
        assert set(sessions._open) == {b}, "the other one is tried again in the next round"
        assert not sessions._open[b]._writing.locked()
    finally:
        userop._pending.pop(b, None)


def test_a_search_runs_the_model_once(host: Host, monkeypatch: pytest.MonkeyPatch) -> None:
    from totalreclaw import embedding, operations

    for city in ("Lisbon", "Oslo", "Porto"):
        host.save(f"User has a friend in {city}", force=True)
    asked: list[str] = []

    def model(text: str) -> list[float]:
        asked.append(text)
        return word_vector(text)

    monkeypatch.setattr(embedding, "get_embedding", model)
    monkeypatch.setattr(operations, "get_embedding", model)
    monkeypatch.setattr(operations, "decrypt_embedding", lambda *_a: [0.5] * 8)  # of another model
    assert len(host.texts("friend in Lisbon")) == 3, "words still find them"
    assert asked == ["friend in Lisbon"]


def test_without_the_model_the_answer_says_what_was_not_checked(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    def no_model(_text: str) -> list[float]:
        raise RuntimeError("no model")

    monkeypatch.setattr("totalreclaw.embedding.get_embedding", no_model)
    saved = host.save("User lives in Lisbon")
    assert saved["stored"] is True and "words only" in saved["note"]


def test_a_connection_that_may_only_write_sees_no_stored_text(host: Host, server: TestClient) -> None:
    writer = Host(server, PHRASE_A, scope="memory.write")
    first = host.save("User lives in Lisbon")
    answer = writer.save("User lives in Lisbon")
    assert answer["already_stored"] is True and answer["memory_id"] == first["memory_id"]
    near = writer.save("User lives in Lisbon now")
    assert near["possible_duplicate"] is True and "replaces=" in near["reason"]
    assert "Lisbon" not in json.dumps([answer, near])
    assert "Lisbon" in json.dumps(host.save("User lives in Lisbon now"))


def eventually(check: Callable[[], bool]) -> None:
    until = time.monotonic() + 5
    while not check():
        assert time.monotonic() < until
        time.sleep(0.01)


def end_all(server: TestClient, phrase: str) -> None:
    header = signed_in(server, phrase)
    for entry in listed(server, header):
        assert server.delete(f"/connections/{entry['id']}", headers=header).status_code == 204


def test_the_end_of_the_last_connection_closes_the_session_at_once(
    host: Host, server: TestClient, relay: FakeRelay
) -> None:
    Host(server, PHRASE_B).call("status")
    host.save("User lives in Lisbon")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    end_all(server, PHRASE_A)
    eventually(lambda: set(sessions._open) == {B} and len(folders(server)) == 1)
    assert relay.signed_out == [A]


def test_a_call_that_runs_ends_first_and_no_other_gets_the_session(host: Host, server: TestClient) -> None:
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]

    async def both() -> None:
        async with sessions.use(A):
            sessions.close_vault(A)
            await asyncio.sleep(0.05)
            assert set(sessions._open) == {A}
            with pytest.raises(ToolError):
                async with sessions.use(A):
                    pass

    assert server.portal is not None
    server.portal.call(both)
    eventually(lambda: sessions._open == {})


def test_a_change_that_waits_is_not_made_after_the_stop(host: Host, server: TestClient) -> None:
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]

    async def change() -> None:
        async with sessions.use(A) as session, session.writing():
            pytest.fail("a change after the stop")

    async def both() -> None:
        async with sessions.use(A) as session, session.writing():
            waiting = [asyncio.create_task(change()) for _ in range(3)]
            await asyncio.sleep(0.05)
            sessions.close_vault(A)
        for answer in await asyncio.gather(*waiting, return_exceptions=True):
            assert isinstance(answer, ToolError) and str(answer) == NOT_CONNECTED

    assert server.portal is not None
    server.portal.call(both)
    eventually(lambda: sessions._open == {})


@pytest.mark.parametrize("held", ["embed", "remember"])
def test_a_save_that_runs_ends_at_the_stop(
    host: Host, server: TestClient, relay: FakeRelay, monkeypatch: pytest.MonkeyPatch, held: str
) -> None:
    host.call("status")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    session = sessions._open[A]
    here = threading.Event()

    async def hangs(*_args: Any, **_kw: Any) -> None:
        here.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(session if held == "embed" else session.client, held, hangs)
    facts = [
        {"text": f"User has a friend in {city}"}
        for city in (("Oslo",) if held == "remember" else ("Oslo", "Porto"))
    ]
    assert server.portal is not None
    with ThreadPoolExecutor(1) as pool:
        call = pool.submit(host.call, "remember", facts=facts)
        assert here.wait(10)
        sent = len(relay.seen)
        server.portal.call(sessions.close_vault, A)
        assert call.result(10) == {"error": NOT_CONNECTED}
    eventually(lambda: sessions._open == {})
    assert "/v1/bundler" not in [path for path, _account in relay.seen[sent:]]


def test_a_call_that_ran_during_the_stop_gives_no_answer(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.save("User lives in Lisbon")
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    recall = sessions._open[A].client.recall

    async def stopped(*args: Any, **kw: Any) -> Any:
        found = await recall(*args, **kw)
        assert found
        sessions.close_vault(A)
        return found

    monkeypatch.setattr(sessions._open[A].client, "recall", stopped)
    assert host.call("recall", query="Lisbon") == {"error": NOT_CONNECTED}


@pytest.mark.parametrize("how", ["revoke", "reuse"])
@pytest.mark.parametrize("other", [None, "connection", "sign-in"])
def test_the_host_ends_the_last_connection_while_a_call_runs(
    host: Host,
    server: TestClient,
    clock: FixedClock,
    monkeypatch: pytest.MonkeyPatch,
    how: str,
    other: str | None,
) -> None:
    """Also when the host ends it, or a token that was used before: nothing waits for the clean-up."""
    Host(server, PHRASE_B)
    host.save("User lives in Lisbon")
    if how == "reuse":
        assert server.post("/oauth/token", data=refresh_form(host.refresh_token)).status_code == 200
        clock.advance(REFRESH_REPEAT_S + 1)
    if other == "connection":
        Host(server, PHRASE_A)
    if other == "sign-in":  # the user is connecting again: the code is not changed for tokens yet
        link, _verifier = start(server)
        assert server.get(send_keys(server, link, bundle_of(PHRASE_A), prefix=b"test")).status_code == 302
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    recall = sessions._open[A].client.recall
    here, go_on = threading.Event(), threading.Event()

    async def slow(*args: Any, **kw: Any) -> Any:
        found = await recall(*args, **kw)
        here.set()
        while not go_on.is_set():
            await asyncio.sleep(0.01)
        return found

    monkeypatch.setattr(sessions._open[A].client, "recall", slow)
    with ThreadPoolExecutor(1) as pool:
        call = pool.submit(host.call, "recall", query="Lisbon")
        assert here.wait(10)
        if how == "revoke":
            form = {"token": host.refresh_token, "client_id": "grok"}
            assert server.post("/oauth/revoke", data=form).status_code == 200
        else:
            assert server.post("/oauth/token", data=refresh_form(host.refresh_token)).status_code == 400
        go_on.set()
        answer = call.result(10)
    left = {row["vault_id"] for row in rows(server, "SELECT vault_id FROM vaults")}
    if other:
        assert answer["memories"] and left == {A, B}
    else:
        assert answer == {"error": NOT_CONNECTED} and left == {B}


def test_only_a_few_sessions_may_wait_for_their_last_call(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.call("status")
    monkeypatch.setattr("totalreclaw_enclave.memory.sessions.MAX_ENDING", 1)
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    monkeypatch.setattr(sessions, "_settings", dataclasses.replace(sessions._settings, max_vaults=0))
    other = Host(server, PHRASE_B)

    async def both() -> None:
        async with sessions.use(A):
            sessions.close_vault(A)
            with pytest.raises(ToolError):
                async with sessions.use(B):
                    pass

    assert server.portal is not None
    server.portal.call(both)
    eventually(lambda: sessions._open == {})
    assert "error" not in other.call("status")


def test_sessions_that_wait_for_their_last_call_keep_nobody_out(
    host: Host, server: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.call("status")
    monkeypatch.setattr("totalreclaw_enclave.memory.sessions.MAX_ENDING", 1)
    sessions = server.memory.sessions  # type: ignore[attr-defined]
    Host(server, PHRASE_B)

    async def both() -> None:
        async with sessions.use(A):
            sessions.close_vault(A)
            async with sessions.use(B):
                pass

    assert server.portal is not None
    server.portal.call(both)


def test_a_search_does_not_wait_for_an_open_write_after_a_new_sign_in(
    host: Host, server: TestClient, relay: FakeRelay
) -> None:
    host.call("recall", query="warm")
    relay.world.mine_delay = 30.0
    host.call("remember", facts=[{"text": "User lives in Lisbon"}])
    Host(server, PHRASE_A)
    before = time.monotonic()
    assert "error" not in host.call("recall", query="Lisbon")
    assert time.monotonic() - before < 5
