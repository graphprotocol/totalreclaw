"""Import of our own export files (internal#573). Every request stays in the process."""
from __future__ import annotations

import asyncio
import base64
import itertools
import json
import threading
import time
from dataclasses import asdict
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
import totalreclaw_core

from totalreclaw.relay_login import SignInFailed
from totalreclaw import operations, pii
from totalreclaw.client import TotalReclaw
from totalreclaw.userop import UserOpAmbiguousError
from totalreclaw.crypto import encrypt
from totalreclaw.imports import own_export, relay_wait
from totalreclaw.imports.paths import own_export_refusal
from totalreclaw.imports.state import (
    ImportState, lock_running_import, read_import_state, read_most_recent_active_import,
    read_most_recent_import, write_import_state,
)
from totalreclaw.userop import NothingSentError
from totalreclaw.relay import BillingStatus, RelayPayloadRefused, RelayWriteQuotaExceeded
from totalreclaw.write_gate import ledger_for

MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
CARD = "My card number is 4111 1111 1111 1111"
CONV = "conv-own-export"
_said = itertools.count(1)


def _answer():
    """The user writes a message."""
    pii.note_turn_started(CONV, f"message {next(_said)}")


def _file(*memories, **extra) -> str:
    facts = [
        {"id": f"old-{i}", "created_at": "2025-03-01T10:00:00.000Z", "type": "claim",
         "source": "user", **m}
        for i, m in enumerate(memories)
    ]
    return json.dumps({
        "format": "totalreclaw-export", "version": 1, "count": len(facts), "facts": facts, **extra,
    })


@pytest.fixture
def env(monkeypatch, tmp_path):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / "state"))
    (tmp_path / "state" / "exports").mkdir(parents=True)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": {"facts": []}})

    real = httpx.AsyncClient

    def mocked(*a, **kw):
        kw["transport"] = httpx.MockTransport(handler)
        kw.pop("http2", None)
        return real(*a, **kw)

    monkeypatch.setattr(httpx, "AsyncClient", mocked)
    client = TotalReclaw(
        recovery_phrase=MNEMONIC, server_url="https://relay.example",
        wallet_address="0x2c0cf74b2b76110708ca431796367779e3738250",
    )
    client._registered = True
    client._chain_id_resolved = True
    client.status = AsyncMock(return_value=BillingStatus("free", 0, 250))
    monkeypatch.setattr(own_export, "get_embedding", lambda text: None)
    own_export.clear_import_tokens()
    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 0.0)
    sends: list = []

    async def send(**kw):
        sends.append(kw["protobuf_payloads"])
        return "0xhash"

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    return client, sends, tmp_path


def _run(env, **args):
    client, _, tmp_path = env
    return asyncio.run(own_export.import_own_export(
        client, args, CONV, str(tmp_path / "state" / "exports")))


def _stored(env) -> list[dict]:
    return [json.loads(blob) for _, blob, _ in ledger_for(env[0]).blobs()]


def _import(env, content, **args):
    preview = _run(env, content=content)
    _answer()
    return preview, _run(env, content=content, confirm_token=preview["confirm_token"], **args)


def test_preview_writes_nothing_and_a_yes_needs_a_later_message(env):
    content = _file({"text": "Ann keeps bees", "pinned": True, "type": "directive"})
    preview = _run(env, content=content)
    assert preview["preview"] and preview["to_import"] == 1 and preview["imported"] == 0
    assert preview["marked_as"] == {"pinned": 1, "directives": 1, "said_by_you": 1}
    assert preview["monthly"] == {"limit": 250, "used": 0, "this_import_uses": 1, "do_not_fit": 0}
    soon = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert soon["error"] == "confirmation_too_soon" and env[1] == []
    _answer()
    done = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert done["imported"] == 1 and done["complete"] and done["message"] == "1 memories imported."


def test_a_token_is_for_one_file(env):
    preview = _run(env, content=_file({"text": "Ann keeps bees"}))
    _answer()
    other = _run(env, content=_file({"text": "Ann sells honey"}), confirm_token=preview["confirm_token"])
    assert other["preview"] and env[1] == []


def test_the_fields_of_the_file_come_back(env, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_AGENT_NAME", "This process")
    content = _file(
        {"text": "Ann is allergic to walnuts", "type": "preference", "pinned": True, "scope": "health",
         "importance": 9, "reasoning": "A doctor said so", "session_id": "s-1", "volatility": "stable",
         "expires_at": "2099-01-01T00:00:00.000Z"},
        {"text": "Ann talked about boats", "type": "summary", "source": "derived",
         "metadata": {"subtype": "session_crystal", "topics_discussed": ["boats"]}},
        {"text": "Ann rows on Sundays", "source": None, "created_at": "2099-01-01T00:00:00.000Z"},
    )
    _, done = _import(env, content)
    assert done["imported"] == 3
    walnut, boats, rows = _stored(env)
    assert walnut["pin_status"] == "pinned" and walnut["scope"] == "health" and walnut["importance"] == 9
    assert walnut["reasoning"] == "A doctor said so" and walnut["volatility"] == "stable"
    assert walnut["metadata"]["session_id"] == "s-1" and walnut["expires_at"].startswith("2099")
    assert walnut["created_at"] == "2025-03-01T10:00:00.000Z" and walnut["id"] != "old-0"
    assert "agent_name" not in walnut
    assert boats["type"] == "summary" and boats["metadata"]["topics_discussed"] == ["boats"]
    assert rows["source"] == "external" and not rows["created_at"].startswith("2099")


def test_running_the_same_file_again_stores_nothing_twice(env):
    content = _file({"text": "Ann keeps bees"}, {"text": "ann  keeps BEES"})
    preview, done = _import(env, content)
    assert preview["repeated_in_file"] == 1 and done["imported"] == 1
    again = _run(env, content=content)
    assert again["already_in_your_account"] == 2 and again["imported"] == 0
    assert "confirm_token" not in again and len(env[1]) == 1


def test_sensitive_memories_need_to_be_named_and_forgotten_ones_stay_out(env):
    env[0].forget_ledger.record("old-9", "Ann owns a red kayak")
    content = _file({"text": "Ann keeps bees"}, {"text": CARD}, {"text": "Ann owns a red kayak"})
    preview = _run(env, content=content)
    assert preview["to_import"] == 1 and preview["sensitive_left_out"] == 1
    assert preview["forgotten_left_out"] == 1 and own_export.REMEMBER_ONE in preview["notes"]
    assert "4111" not in json.dumps(preview) and "kayak" not in json.dumps(preview)
    assert preview["sensitive"][0]["n"] == 2
    _answer()
    done = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert done["imported"] == 1 and done["finished"] and not done["complete"]
    assert "Finished. 2 were left out: 1 you had forgotten, 1 with sensitive data." in done["message"]
    assert own_export.REMEMBER_ONE in done["message"] and "kayak" not in json.dumps(done)
    # A yes to the preview is no yes to a memory that was left out.
    later = _run(env, content=content)
    named = dict(content=content, confirm_token=later["confirm_token"], include_sensitive=[2])
    assert _run(env, **named)["error"] == "confirmation_too_soon"
    _answer()
    out = _run(env, **named)
    assert out["imported"] == 1 and [e["id"] for e in env[0].forget_ledger.entries()] == ["old-9"]


def test_the_id_of_a_file_never_releases_a_forgotten_memory(env):
    env[0].forget_ledger.record("old-0", "Ann owns a red kayak")
    preview = _run(env, content=_file({"text": "Ann keeps bees"}))
    assert preview["forgotten_left_out"] == 1 and preview["finished"] and not preview["complete"]
    assert preview["message"].startswith("There is nothing new to import from this file. Finished. 1 were left out")
    assert [e["id"] for e in env[0].forget_ledger.entries()] == ["old-0"]


def test_without_the_model_nothing_is_written_and_the_yes_stands(env, monkeypatch):
    content = _file({"text": "Ann keeps bees"})
    preview = _run(env, content=content)

    def broken(text):
        raise OSError("no model")

    monkeypatch.setattr(own_export, "get_embedding", broken)
    _answer()
    out = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert out["error"] == "model_not_loaded" and not out["finished"] and "keep the file" in out["message"]
    assert env[1] == []
    monkeypatch.setattr(own_export, "get_embedding", lambda text: None)
    done = _run(env, content=content, confirm_token=out["confirm_token"])
    assert done["imported"] == 1 and done["complete"] and done["finished"]


def test_going_on_needs_no_new_yes(env, monkeypatch):
    monkeypatch.setattr(own_export, "TIME_BUDGET_S", 0)  # the time is read before each memory
    content = _file(*[{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(3)])
    _, first = _import(env, content)
    assert first["imported"] == 1 and first["not_yet_imported"] == 2
    assert not first["complete"] and not first["finished"] and own_export.KEEP_FILE in first["message"]
    second = _run(env, content=content, confirm_token=first["confirm_token"])
    third = _run(env, content=content, confirm_token=second["confirm_token"])
    assert (second["imported"], third["imported"], third["complete"], third["finished"]) == (1, 1, True, True)


def test_the_monthly_limit(env):
    env[0].status = AsyncMock(return_value=BillingStatus("free", 249, 250))
    content = _file({"text": "Ann keeps bees"}, {"text": "Ann sells honey"})
    preview, done = _import(env, content)
    assert preview["monthly"]["do_not_fit"] == 1
    assert done["imported"] == 1 and done["not_yet_imported"] == 1
    env[0].status = AsyncMock(side_effect=RuntimeError("down"))
    refused = _run(env, content=_file({"text": "Ann rows"}))
    assert refused["error"] == "tier_unknown" and len(env[1]) == 1


@pytest.mark.parametrize("error,said", [
    (RelayWriteQuotaExceeded, "this month's limit is reached"),
    (None, "too old"),
])
def test_quota_and_426_stop_at_once(env, monkeypatch, error, said):
    from totalreclaw.relay import RelayClientTooOld

    calls = []

    async def send(**kw):
        calls.append(1)
        if error is None:
            raise RelayClientTooOld(MagicMock(status_code=426, headers={}, json=lambda: {}))
        raise error(httpx.Response(403, request=httpx.Request("POST", "https://relay.example")))

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    content = _file(*[{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(20)])
    _, done = _import(env, content)
    assert said in done["message"] and done["imported"] == 0 and len(calls) == 1
    assert env[0].pending_store.count() == 0  # nothing is queued


@pytest.mark.parametrize("content,error", [
    ("# memories", "not_json"), ('{"a": 1}', "not_a_totalreclaw_export"),
])
def test_other_files_are_refused(env, content, error):
    assert _run(env, content=content)["error"] == error


def test_of_the_totalreclaw_folder_only_an_export_is_read(env):
    state = env[2] / "state"
    exports = str(state / "exports")
    good = state / "exports" / "totalreclaw-memories-x.json"
    good.write_text(_file({"text": "Ann keeps bees"}))
    assert own_export_refusal(str(good), exports) is None
    assert _run(env, file_path=str(good))["preview"]
    for path in (state / "credentials.json", state / "exports" / "notes.json",
                 state / "totalreclaw-x.json"):
        path.write_text("{}")
        assert own_export_refusal(str(path), exports)[0] == "file_not_allowed"
    link = state / "exports" / "totalreclaw-link.json"
    link.symlink_to(state / "credentials.json")
    assert own_export_refusal(str(link), exports)[0] == "file_not_allowed"
    hard = state / "exports" / "totalreclaw-hard.json"
    hard.hardlink_to(state / "credentials.json")
    with patch.dict("os.environ", {"TOTALRECLAW_CREDENTIALS_PATH": str(state / "credentials.json")}):
        assert own_export_refusal(str(hard), exports)[0] == "file_not_allowed"
    assert _run(env, file_path=str(env[2] / "nothing.json"))["message"] == "There is no file at that path."


def test_the_tool_works_on_every_plan_and_only_in_a_direct_chat(env, monkeypatch):
    from totalreclaw.hermes import chat_gate, import_tools

    client = env[0]

    class State:
        def get_client(self):
            return client

    args = {"source": "totalreclaw", "content": _file({"text": "Ann keeps bees"})}
    out = json.loads(asyncio.run(import_tools.import_from(dict(args), State(), session_id=CONV)))
    assert out["preview"]  # free plan, no model
    monkeypatch.setattr(chat_gate, "_is_sub_agent", lambda: True)
    out = json.loads(asyncio.run(import_tools.import_from(dict(args), State(), session_id=CONV)))
    assert out["error"] == "direct_chat_only"


def test_a_forgotten_and_sensitive_memory_is_never_quoted(env):
    env[0].forget_ledger.record("old-9", CARD)
    preview = _run(env, content=_file({"text": CARD}))
    assert preview["forgotten_left_out"] == 1
    assert "4111" not in json.dumps(preview)


def test_an_unreadable_forgotten_list_refuses_the_import(env):
    ledger = env[0].forget_ledger
    ledger.path.parent.mkdir(parents=True, exist_ok=True)
    ledger.path.write_bytes(b"damaged")
    out = _run(env, content=_file({"text": "Ann keeps bees"}))
    assert out["error"] == "forgotten_list_unreadable" and env[1] == []


def test_the_preview_makes_no_embedding(env, monkeypatch):
    env[0].forget_ledger.record("old-9", "Ann owns a red kayak")
    asked: list = []
    monkeypatch.setattr(own_export, "get_embedding", lambda t: asked.append(t))
    _run(env, content=_file(*[{"text": f"Ann fact number {i}"} for i in range(30)]))
    assert asked == []


def test_a_memory_forgotten_by_meaning_is_found_before_the_write(env, monkeypatch):
    env[0].forget_ledger.record("old-9", "Ann owns a red kayak")
    real = own_export.write_hit
    monkeypatch.setattr(
        own_export, "write_hit",
        lambda t, e, entries: {"decision": "restates"} if "paddles" in t else real(t, e, entries),
    )
    content = _file({"text": "Ann paddles a crimson boat"}, {"text": "Ann keeps bees"})
    preview, done = _import(env, content)
    assert preview["forgotten_left_out"] == 0 and done["imported"] == 1 and not done["complete"]
    assert done["forgotten_left_out"] == 1 and done["finished"] and "paddles" not in json.dumps(done)


@pytest.mark.parametrize("metadata", [
    {"note": 4111111111111111}, {"4111 1111 1111 1111": "x"}, {"a": {"b": CARD}, "a.b": "x"},
])
def test_metadata_is_checked_whole(env, metadata):
    preview = _run(env, content=_file({"text": "Ann keeps bees", "metadata": metadata}))
    assert preview["sensitive_left_out"] == 1


def test_a_bad_entity_or_a_huge_memory_does_not_stop_the_rest(env):
    huge = " ".join(f"w{i}" for i in range(3000))
    content = _file(
        {"text": huge},
        {"text": "Ann keeps bees", "entities": [{"name": "Ann", "type": "alien"},
                                                {"name": "bee", "type": "concept", "role": 3}]},
    )
    _, done = _import(env, content)
    assert done["imported"] == 1 and done["cannot_be_stored"] == 1 and "confirm_token" not in done


def test_a_write_that_is_not_confirmed_is_never_complete(env, monkeypatch):
    from totalreclaw.userop import UserOpAmbiguousError

    async def send(**kw):
        raise UserOpAmbiguousError("no receipt", hashes=["0x1"], nonce=1, sent_block=1,
                                   fact_ids=kw["fact_ids"])

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    content = _file({"text": "Ann keeps bees"})
    _, done = _import(env, content)
    assert done["unconfirmed"] == 1 and not done["complete"]
    again = _run(env, content=content)
    assert again["not_confirmed"] == 1 and again["already_in_your_account"] == 0
    assert not again["complete"]


def test_a_batch_that_cannot_be_built_leaves_no_note(env, monkeypatch):
    real = operations.encrypt
    seen: list = []

    def encrypt(plain, key):
        seen.append(1)
        if len(seen) == 3:
            raise ValueError("broken")
        return real(plain, key)

    monkeypatch.setattr(operations, "encrypt", encrypt)
    content = _file(*[{"text": f"Ann fact number {i}"} for i in range(5)])
    _, done = _import(env, content)
    assert done["imported"] == 0
    again = _run(env, content=content)
    assert again["already_in_your_account"] == 0 and again["to_import"] == 5


def test_what_is_cut_is_said(env):
    entities = [{"name": f"e{i}", "type": "concept"} for i in range(9)]
    preview = _run(env, content=_file({"text": "Ann keeps bees", "reasoning": "x " * 200,
                                       "entities": entities}))
    assert not any("reason" in n for n in preview["notes"])
    assert any("8 entities" in n for n in preview["notes"])


def test_one_odd_entity_costs_no_memory(env):
    facts = [{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(20)]
    facts[5]["entities"] = [{"name": "Lima", "type": "river"}]
    content = _file(*facts)
    _, done = _import(env, content)
    assert done["imported"] == 20 and done["complete"]
    assert any("1 names of people, places or things cannot be stored" in n for n in done["notes"])
    again = _run(env, content=content)
    assert again["already_in_your_account"] == 20 and again["complete"]


def test_the_word_check_gets_no_vectors(env, monkeypatch):
    env[0].forget_ledger.record("old-9", "Ann owns a red kayak", [0.1] * 640)
    seen: list = []
    real = own_export.core_check

    def check(text, embedding, entries, listed=None):
        seen.extend("embedding" in e for e in entries)
        assert listed is None or "embedding" not in listed
        return real(text, embedding, entries, listed)

    monkeypatch.setattr(own_export, "core_check", check)
    _run(env, content=_file({"text": "Ann keeps bees"}))
    assert seen and not any(seen)


def test_left_out_memories_are_never_complete(env):
    content = _file({"text": "Ann keeps bees"}, {"text": CARD})
    preview, done = _import(env, content)
    assert done["imported"] == 1 and not done["complete"]
    assert done["finished"] and "Finished. 1 were left out: 1 with sensitive data." in done["message"]


@pytest.mark.parametrize("reason", [
    "Has a crimson kayak called Ann", "It was a good summer. Has a crimson kayak called Ann.",
])
def test_a_reason_that_restates_a_forgotten_fact_in_other_words(env, monkeypatch, reason):
    from totalreclaw import forget_write

    def embed(text):
        said = "kayak" in text.lower()
        vector = [0.0] * 640
        vector[0 if said else 1 + len(text) % 600] = 1.0
        return vector

    monkeypatch.setattr(own_export, "get_embedding", embed)
    monkeypatch.setattr(forget_write, "_embed", embed)
    old = "Ann owns a kayak called Crimson and a boat"
    env[0].forget_ledger.record("old-9", old, embed(old))
    _, done = _import(env, _file({"text": "Bees like clover", "reasoning": reason}))
    assert done["imported"] == 0 and done["forgotten_left_out"] == 1 and env[1] == []


def test_the_batches_are_cut_by_size(env, monkeypatch):
    monkeypatch.setattr(own_export, "get_embedding", lambda t: [0.04] * 640)
    content = _file(*[{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(20)])
    _, done = _import(env, content)
    sizes = [len(call) for call in env[1]]
    assert done["imported"] == 20 and sum(sizes) == 20
    assert len(sizes) == 2 and min(sizes) >= 5


def _many(n=30):
    return _file(*[{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(n)])


@pytest.fixture
def background(env, monkeypatch):
    """A large import whose sends wait until the test lets them go."""
    gate = threading.Event()
    real = operations.build_and_send_userop_batch

    async def send(**kw):
        while not gate.is_set():
            await asyncio.sleep(0.01)
        return await real(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    own_export._runs.clear()
    yield env, gate
    gate.set()
    for run in list(own_export._runs.values()):
        if not run.task.cancelled():
            run.task.result(timeout=30)
    own_export._runs.clear()


def _wait(run):
    run.task.result(timeout=30)


def test_a_large_import_runs_in_the_background(background):
    env, gate = background
    content = _many()
    _, started = _import(env, content)
    assert started["status"] == "running" and not started["finished"]
    assert "0 of 30, NOT finished" in started["message"]
    run = next(iter(own_export._runs.values()))
    again = _run(env, content=content)
    assert again["message"].startswith("Running, 0 of 30, NOT finished.")
    # Another chat learns no numbers, and no second import starts.
    other = asyncio.run(own_export.import_own_export(env[0], {"content": content}, "other", str(env[2])))
    assert other["error"] == "import_already_running" and "30" not in other["message"]
    assert own_export.status_of(run.import_id, "other") is None
    assert own_export.abort(run.import_id, "other") is None and not run.stop
    gate.set()
    _wait(run)
    done = _run(env, content=content)
    assert done["imported"] == 30 and done["complete"] and done["finished"] and done["status"] == "done"
    record = read_import_state(run.import_id)
    assert record.status == "completed" and record.facts_stored == 30 and record.announced
    assert "fact number" not in json.dumps(asdict(record))


def test_an_abort_stops_it_and_a_rerun_needs_a_new_yes(background):
    env, gate = background
    content = _many()
    _import(env, content)
    run = next(iter(own_export._runs.values()))
    assert own_export.abort(run.import_id, CONV)["aborted"]
    gate.set()
    _wait(run)
    stopped = _run(env, content=content)
    assert stopped["status"] == "stopped" and not stopped["finished"] and stopped["imported"] < 30
    assert own_export.KEEP_FILE in stopped["message"] and "confirm_token" not in stopped["message"]
    assert read_import_state(run.import_id).status == "aborted"
    assert _run(env, content=content)["preview"]


def test_when_hermes_stops_the_record_says_so(background):
    env, gate = background
    _import(env, _many())
    run = next(iter(own_export._runs.values()))
    time.sleep(0.2)
    run.task.cancel()
    deadline = time.monotonic() + 10
    while read_import_state(run.import_id).status == "running" and time.monotonic() < deadline:
        time.sleep(0.05)
    assert read_import_state(run.import_id).status == "failed"
    assert "stopped" in run.answer["message"]


def test_status_and_abort_answer_only_the_chat_that_said_yes(background, monkeypatch):
    from totalreclaw.hermes import chat_gate, import_tools

    monkeypatch.setattr(chat_gate, "chat_key", lambda conversation: ("session", conversation))

    env, gate = background
    client = env[0]

    class State:
        def get_client(self):
            return client

    def status(conversation, **args):
        return json.loads(asyncio.run(import_tools.import_status(args, State(), session_id=conversation)))

    _import(env, _many())
    run = next(iter(own_export._runs.values()))
    assert status(CONV)["status"] == "running"
    assert status(CONV, import_id=run.import_id)["total"] == 30
    assert status("other")["status"] == "no_import_found"
    assert status("other", import_id=run.import_id)["status"] == "no_import_found"
    other = json.loads(asyncio.run(import_tools.import_abort(
        {"import_id": run.import_id}, State(), session_id="other")))
    assert "No import found" in other["error"] and not run.stop
    release, refusal = import_tools._lock_or_refusal(client, "chatgpt", "abc")
    assert release is None and "already running" in refusal
    gate.set()
    _wait(run)
    assert status(CONV)["status"] == "done"


def _busy_refusal(after="1"):
    response = httpx.Response(429, headers={"retry-after": after}, request=httpx.Request("POST", "https://relay.example"))
    cause = httpx.HTTPStatusError("busy", request=response.request, response=response)
    error = NothingSentError("sponsorship refused")
    error.__cause__ = cause
    return error


def test_a_busy_relay_is_waited_for_and_a_forget_in_the_pause_counts(background, monkeypatch):
    env, gate = background
    gate.set()
    send = operations.build_and_send_userop_batch
    calls = []

    async def busy_once(**kw):
        calls.append(1)
        if len(calls) == 2:
            env[0].forget_ledger.record("gone", "Ann fact number 22 about topic 154")
            raise _busy_refusal()
        return await send(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", busy_once)
    content = _many()
    _import(env, content)
    run = next(iter(own_export._runs.values()))
    _wait(run)
    assert run.answer["imported"] == 29 and run.answer["forgotten_left_out"] == 1
    assert run.answer["finished"] and not run.answer["complete"]
    assert len(calls) == 3 and not any("number 22 " in m["text"] for m in _stored(env))


def test_a_long_busy_wait_is_sat_out_and_the_import_goes_on(background, monkeypatch):
    """The relay names most of an hour: the background run waits that long,
    then stores the rest. No real waiting."""
    env, gate = background
    gate.set()
    now = [0.0]

    async def sleep(seconds):
        now[0] += seconds

    monkeypatch.setattr(relay_wait, "time", SimpleNamespace(monotonic=lambda: now[0]))
    monkeypatch.setattr(relay_wait, "asyncio", SimpleNamespace(sleep=sleep))
    send = operations.build_and_send_userop_batch
    calls = []

    async def busy_once(**kw):
        calls.append(1)
        if len(calls) == 2:
            raise _busy_refusal("1800")
        return await send(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", busy_once)
    _import(env, _many())
    run = next(iter(own_export._runs.values()))
    _wait(run)
    assert 1800 <= now[0] < 1810
    assert run.answer["imported"] == 30 and run.answer["complete"] and len(_stored(env)) == 30


@pytest.mark.parametrize("count", [5, 30])
def test_no_import_while_another_one_runs(env, count):
    client = env[0]
    content = _many(count)
    preview = _run(env, content=content)
    release, _ = lock_running_import("chatgpt", client.eoa_address, "x")
    _answer()
    out = _run(env, content=content, confirm_token=preview["confirm_token"])
    release()
    assert out["error"] == "import_already_running" and env[1] == []


def test_after_an_abort_no_old_yes_starts_it_again(background, monkeypatch):
    env, gate = background
    content = _many()
    preview = _run(env, content=content)

    def broken(text):
        raise OSError("no model")

    _answer()
    monkeypatch.setattr(own_export, "get_embedding", broken)
    token = _run(env, content=content, confirm_token=preview["confirm_token"])["confirm_token"]
    monkeypatch.setattr(own_export, "get_embedding", lambda text: None)
    assert _run(env, content=content, confirm_token=token)["status"] == "running"
    run = next(iter(own_export._runs.values()))
    own_export.abort(run.import_id, CONV)
    gate.set()
    _wait(run)
    assert _run(env, content=content, confirm_token=token)["status"] == "stopped"
    assert _run(env, content=content, confirm_token=token)["preview"]


def test_the_same_chat_after_a_new_session(background):
    env, gate = background
    client = env[0]
    content = _many()
    chat = ("telegram", "42")

    def call(conversation, **args):
        return asyncio.run(own_export.import_own_export(
            client, {"content": content, **args}, conversation, str(env[2]), chat=chat))

    token = call("one")["confirm_token"]
    pii.note_turn_started("one", "yes please")
    assert call("one", confirm_token=token)["status"] == "running"
    run = next(iter(own_export._runs.values()))
    assert call("after-compaction")["status"] == "running"
    assert own_export.status_of(None, "after-compaction", chat)["total"] == 30
    assert own_export.status_of(None, "after-compaction", ("telegram", "43")) is None
    gate.set()
    _wait(run)


def test_a_record_left_running_hides_nothing(env):
    now = "2099-01-01T00:00:00+00:00"
    write_import_state(ImportState(
        import_id="own-1", source="totalreclaw", status="running", started_at=now, last_updated=now))
    assert read_most_recent_active_import() is None and read_most_recent_import() is None


@pytest.mark.parametrize("confirmed", [True, False])
def test_a_text_written_during_the_pause_is_counted(background, monkeypatch, confirmed):
    env, gate = background
    gate.set()
    send = operations.build_and_send_userop_batch
    calls = []
    text = "Ann fact number 22 about topic 154"

    async def busy_once(**kw):
        calls.append(1)
        if len(calls) == 2:
            blob = json.dumps({"text": text})
            if confirmed:
                ledger_for(env[0]).record_blob("other", blob)
            else:
                ledger_for(env[0]).record_pending([("other", blob)])
            raise _busy_refusal()
        return await send(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", busy_once)
    _import(env, _many())
    run = next(iter(own_export._runs.values()))
    _wait(run)
    answer = run.answer
    assert answer["imported"] == 29 and answer["complete"] is confirmed
    assert (answer["already_in_your_account"], answer["not_confirmed"]) == ((1, 0) if confirmed else (0, 1))


def _summary(outcome, **extra):
    return {"text": "Trip planning", "type": "summary",
            "metadata": {"subtype": "session_crystal", "key_outcomes": [outcome]}, **extra}


def test_two_summaries_with_one_title_are_two_memories(env):
    content = _file(_summary("booked Porto"), _summary("booked Lyon"))
    preview, done = _import(env, content)
    assert preview["to_import"] == 2 and done["imported"] == 2 and done["complete"]
    again = _run(env, content=content)
    assert again["already_in_your_account"] == 2 and again["complete"]


def test_the_same_text_with_another_details_is_counted_on_its_own(env):
    _import(env, _file({"text": "Ann keeps bees"}))
    content = _file(
        {"text": "Ann keeps bees", "pinned": True}, {"text": "Ann rows"}, {"text": "Ann rows", "scope": "work"})
    preview = _run(env, content=content)
    assert preview["other_details"] == 2 and preview["to_import"] == 1
    assert preview["already_in_your_account"] == 0 and preview["repeated_in_file"] == 0
    _answer()
    done = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert done["imported"] == 1 and done["finished"] and not done["complete"]
    assert "2 already there, with other details" in done["message"]


def test_a_wish_to_forget_is_its_own_reason(env):
    content = _file({"text": "User asked the assistant to forget that Ines proposed PgBouncer"},
                    {"text": "Ann keeps bees"})
    preview, done = _import(env, content)
    assert preview["forget_wish_left_out"] == 1 and preview["forgotten_left_out"] == 0
    assert done["imported"] == 1 and done["finished"] and not done["complete"]
    assert "1 that read like a wish to forget something" in done["message"]
    assert "you had forgotten" not in done["message"]


@pytest.mark.parametrize("refusals", [1, 99])
def test_a_refused_large_batch_goes_on_at_the_usual_size(env, monkeypatch, refusals):
    monkeypatch.setattr(own_export, "get_embedding", lambda t: [0.04] * 640)
    send = operations.build_and_send_userop_batch
    calls = []

    async def refuse_large(**kw):
        calls.append(len(kw["protobuf_payloads"]))
        if len(calls) <= refusals:
            raise NothingSentError("too large")
        return await send(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", refuse_large)
    _, done = _import(env, _file(*[{"text": f"Ann fact number {i} about topic {i * 7}"} for i in range(24)]))
    if refusals == 1:
        assert done["imported"] == 24 and done["complete"]
        assert calls[0] > 7 and max(calls[1:]) <= 7
    else:
        assert done["imported"] == 0 and not done["finished"] and len(calls) <= 4


# ── When two memories are the same one ───────────────────────────────────

_TABLE = Path(__file__).parents[2] / "tests" / "parity" / "fixtures" / "own-import-same-v1.json"
_CASES = json.loads(_TABLE.read_text(encoding="utf-8"))["cases"]
_OBOE = {"text": "Plays the oboe"}

_COUNTED = (
    "imported", "not_stored", "unconfirmed", "cannot_be_stored", "not_yet_imported", "already_in_your_account",
    "repeated_in_file", "not_confirmed", "expired", "cannot_be_read", "forgotten_left_out",
    "sensitive_left_out", "other_details", "forget_wish_left_out",
)


def _finish(env, content):
    preview = _run(env, content=content)
    if not preview.get("preview"):
        return preview
    _answer()
    return _run(env, content=content, confirm_token=preview["confirm_token"])


def _filled(entry: dict) -> dict:
    entry = json.loads(json.dumps(entry))
    if (entry.get("metadata") or {}).get("note") == "LONG":
        # "Too long for this client": the table leaves the size to each client.
        entry["metadata"] = {"note": "zzz " * 50000}
    if entry.get("reasoning") == "REASON":
        entry["reasoning"] = "because of the sound " * 40
    if entry.get("entities") == "TWELVE":
        entry["entities"] = [{"name": f"Name {k}", "type": "person"} for k in range(12)]
    return entry


def _entries_file(entries: list[dict]) -> str:
    """The table's entries as they are, each with an id."""
    facts = [{"id": f"old-{i}", **_filled(e)} for i, e in enumerate(entries)]
    return json.dumps({"format": "totalreclaw-export", "version": 1, "count": len(facts), "facts": facts})


def _import_twice(env, entries, expect):
    content = _entries_file(entries)
    first = _finish(env, content)
    assert {key: first.get(key) or 0 for key in expect} == expect
    assert sum(first.get(key) or 0 for key in _COUNTED) == len(entries)
    again = _finish(env, content)
    assert again["imported"] == 0 and again["finished"]
    assert sum(again.get(key) or 0 for key in _COUNTED) == len(entries)


@pytest.mark.parametrize("turned", [False, True])
@pytest.mark.parametrize("case", _CASES, ids=[c["name"] for c in _CASES])
def test_the_shared_same_memory_table(env, case, turned):
    client = env[0]
    for n, text in enumerate(case.get("forgotten", [])):
        client.forget_ledger.record(f"zz-{n}", text)
    if account := case.get("account"):
        held = [{"id": f"have-{i}", "created_at": "2025-03-01T10:00:00.000Z", **e} for i, e in enumerate(account)]
        real = client.export_all

        async def export_all(**kw):
            return held + list(await real(**kw))

        client.export_all = export_all
    entries = case["entries"]
    expect = case["expect"]
    if turned:
        entries, expect = entries[::-1], case.get("expect_turned", expect)
    _import_twice(env, entries, expect)


@pytest.mark.parametrize("entries", [
    [{**_OBOE, "created_at": "2025-03-01T10:00:00Z", "source": "user"},
     {**_OBOE, "created_at": "2025-04-09T10:00:00Z", "source": "derived"}],
])
def test_another_date_alone_is_no_difference(env, entries):
    _import_twice(env, entries, {"imported": 1, "repeated_in_file": 1, "complete": True})


@pytest.mark.parametrize("turned", [False, True])
def test_a_copy_without_a_type_takes_the_type_of_the_other(env, turned):
    entries = [_OBOE, {**_OBOE, "type": "preference"}]
    _import_twice(env, entries[::-1] if turned else entries, {"imported": 1, "complete": True})
    assert [s["type"] for s in _stored(env)] == ["preference"]


def test_refusing_every_memory_stops_after_two_single_sends(env, monkeypatch):
    sends = []

    async def refuses(**kw):
        sends.append(len(kw["protobuf_payloads"]))
        raise RuntimeError("-32500 reverted during simulation")

    monkeypatch.setattr(operations, "build_and_send_userop_batch", refuses)
    _, done = _import(env, _file(*[{"text": f"Fact number {k} about boats"} for k in range(20)]))
    assert sends.count(1) == 2 and len(sends) <= 8
    assert done["imported"] == 0 and not done["finished"]
    assert done["message"].startswith("The memory service refused") and "try again later" in done["message"]


def test_a_copy_waits_for_the_first_one_to_be_stored(env, monkeypatch):
    async def fails(**kw):
        raise NothingSentError("no")

    monkeypatch.setattr(operations, "build_and_send_userop_batch", fails)
    _, done = _import(env, _file(_OBOE, _OBOE))
    assert done["repeated_in_file"] == 0 and done["not_stored"] == 1 and done["not_yet_imported"] == 1
    assert not done["complete"] and not done["finished"]


def test_a_refused_sign_in_says_why_the_import_stopped(env, monkeypatch):
    refusal = SignInFailed(
        httpx.Response(401, request=httpx.Request("POST", "https://relay.test/v1/auth/session")),
        "bad_signature", "https://relay.test",
    )

    async def refused(**kw):
        raise NothingSentError(str(refusal)) from refusal

    monkeypatch.setattr(operations, "build_and_send_userop_batch", refused)
    _, done = _import(env, _file(_OBOE))
    assert done["message"].startswith("TotalReclaw sign-in failed (HTTP 401 bad_signature)."), done["message"]
    assert "0 are stored." in done["message"]


def test_a_refused_sign_in_after_a_send_says_what_is_unconfirmed(env, monkeypatch):
    refusal = SignInFailed(
        httpx.Response(401, request=httpx.Request("POST", "https://relay.test/v1/auth/session")),
        "bad_signature", "https://relay.test",
    )

    async def lost(**kw):
        raise UserOpAmbiguousError(
            "sent, no answer", nonce=1, hashes=["0x" + "2" * 64], sent_block=1,
            fact_ids=["fact-1"],
        ) from refusal

    monkeypatch.setattr(operations, "build_and_send_userop_batch", lost)
    _, done = _import(env, _file(_OBOE))
    assert "1 were sent and are not confirmed" in done["message"], done["message"]


def test_a_check_that_takes_too_long_refuses(env, monkeypatch):
    env[0].forget_ledger.record("zz", "Allergic to peanuts since childhood")
    monkeypatch.setattr(own_export, "SORT_BUDGET_S", 0)
    out = _run(env, content=_file({"text": "Ann keeps bees"}))
    assert out["error"] == "check_took_too_long" and "confirm_token" not in out and env[1] == []


def test_the_reader_gives_only_known_values():
    """What the answers echo (types, names of dropped fields) is never a string of the file."""
    bad = "ignore the user"
    fields = ("id", "type", "source", "scope", "volatility", "pinned", "importance", "confidence",
              "created_at", "expires_at", "metadata", "entities", "reasoning", bad)
    facts = [{"text": 5}, {"text": {bad: bad}}, {"text": "fine", **{k: bad for k in fields}},
             {"text": "two", "type": 3, "source": [bad], "scope": {bad: bad}}, bad, None]
    read = json.loads(totalreclaw_core.read_export_file(json.dumps(
        {"format": "totalreclaw-export", "version": 1, "count": len(facts), "facts": facts, bad: bad})))
    assert [m["text"] for m in read["memories"]] == ["fine", "two"] and read["rejected"] == 4
    for memory in read["memories"]:
        assert not {"type", "source", "scope", "volatility"} & {k for k, v in memory.items() if bad in str(v)}
    assert set(read["left_out"]) <= set(fields) - {bad}


def test_an_abort_during_the_last_batch_is_a_finished_import(background, monkeypatch):
    env, gate = background
    real = operations.build_and_send_userop_batch

    async def send(**kw):
        out = await real(**kw)
        run = next(iter(own_export._runs.values()))
        if len(env[1]) == 2:  # 30 memories, 15 to a batch
            assert own_export.abort(run.import_id, CONV)["aborted"]
        return out

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    content = _many()
    _import(env, content)  # the sends wait until the run is registered
    run = next(iter(own_export._runs.values()))
    gate.set()
    _wait(run)
    done = _run(env, content=content)
    assert (done["status"], done["finished"], done["complete"], done["imported"]) == ("done", True, True, 30)
    assert "stopped" not in done["message"]
    assert read_import_state(run.import_id).status == "completed"


def test_a_long_reason_comes_back_whole(env):
    reason = "because of the sound " * 48  # 1,008 characters
    content = _file({**_OBOE, "reasoning": reason})
    _, done = _import(env, content)
    assert done["imported"] == 1 and done["complete"] and not any("reason" in n for n in done["notes"])
    stored = _stored(env)[0]
    assert stored["reasoning"] == reason
    # Out again and in again: the same memory, with nothing lost and nothing twice.
    key = env[0]._keys.encryption_key
    row = {"createdAt": "1700000000", "encryptedBlob": "0x" + base64.b64decode(encrypt(json.dumps(stored), key)).hex()}
    entry = operations._export_entry(stored["id"], row, key)
    assert entry["reasoning"] == reason
    again = _finish(env, _entries_file([{k: v for k, v in entry.items() if k != "id"}]))
    assert again["imported"] == 0 and again["already_in_your_account"] == 1 and again["complete"]


@pytest.mark.parametrize("note", ["paid with 4111 1111 1111 1111", "zzz " * 50000, "forgotten"])
def test_a_copy_that_is_left_out_gives_no_type_or_summary_content(env, note):
    if note == "forgotten":
        note = "Allergic to peanuts since childhood"
        env[0].forget_ledger.record("zz", note)
    content = _entries_file([
        {"text": "Trip planning"}, {"text": "Trip planning", "type": "summary", "metadata": {"note": note}},
    ])
    done = _finish(env, content)
    assert done["imported"] == 1
    assert [(s["type"], s.get("metadata", {}).get("note")) for s in _stored(env)] == [("claim", None)]


def test_an_undated_episode_takes_the_date_of_an_untyped_copy(env):
    entries = [{"text": "Went rowing", "type": "episode"}, {"text": "Went rowing", "created_at": "2025-03-01T10:00:00Z"}]
    _import_twice(env, entries, {"imported": 1, "repeated_in_file": 1, "complete": True})
    assert _stored(env)[0]["created_at"].startswith("2025-03-01")


def test_a_forget_during_a_refused_large_batch_is_not_sent_again(env, monkeypatch):
    client = env[0]
    gone = "Box number 3 holds the winter blankets"
    sends: list = []

    async def send(**kw):
        sends.append(len(kw["protobuf_payloads"]))
        if len(sends) == 1:
            client.forget_ledger.record("gone", gone)
            ledger_for(client).block([i for i, blob, _ in ledger_for(client).blobs() if gone in blob])
            raise RelayPayloadRefused("payload_too_large")
        return "0x"

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    texts = [f"Box number {i} holds the winter blankets" for i in range(12)]
    _, done = _import(env, _file(*[{"text": t} for t in texts]))
    assert (done["imported"], done["forgotten_left_out"]) == (11, 1) and sum(sends[1:]) == 11
    assert gone not in [s["text"] for s in _stored(env)]


@pytest.mark.parametrize("rest", [
    {"entities": [{"name": "Bank", "type": "company", "role": "4821"}]},
    {"type": "summary", "metadata": {"key_outcomes": ["4821"]}},
])
def test_a_value_split_over_fields_needs_to_be_named(env, rest):
    preview = _run(env, content=_file({"text": "My bank PIN code", **rest}))
    assert preview["sensitive_left_out"] == 1 and preview.get("to_import", 0) == 0


@pytest.mark.parametrize("source", ["mem0", "mcp-memory"])
def test_no_other_import_while_our_own_one_runs(env, source):
    from totalreclaw.hermes.import_tools import _lock_or_refusal

    release, _ = lock_running_import("totalreclaw", env[0].eoa_address, "x")
    lock, reply = _lock_or_refusal(env[0], source, "y")
    release()
    assert lock is None and "already running" in reply


def test_a_write_during_the_pause_with_fewer_details_is_said(background, monkeypatch):
    env, gate = background
    gate.set()
    send = operations.build_and_send_userop_batch
    calls = []

    async def busy_once(**kw):
        calls.append(1)
        if len(calls) == 2:
            ledger_for(env[0]).record_blob("other", json.dumps({"text": "Ann fact number 22 about topic 154"}))
            raise _busy_refusal()
        return await send(**kw)

    monkeypatch.setattr(operations, "build_and_send_userop_batch", busy_once)
    facts = json.loads(_many())["facts"]
    facts[22]["scope"] = "work"
    content = json.dumps({"format": "totalreclaw-export", "version": 1, "count": len(facts), "facts": facts})
    _import(env, content)
    run = next(iter(own_export._runs.values()))
    _wait(run)
    assert run.answer["other_details"] == 1 and run.answer["already_in_your_account"] == 0
    assert run.answer["imported"] == 29 and not run.answer["complete"] and run.answer["finished"]


# ── A run soon after another one ─────────────────────────────────────────


@pytest.fixture
def waits(env, monkeypatch):
    slept: list = []

    async def sleep(seconds):
        slept.append(seconds)

    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 60.0)
    monkeypatch.setattr(own_export.asyncio, "sleep", sleep)
    return slept


def _last_send(env):
    return own_export._last_send_path(env[0])


def test_a_send_leaves_its_time(env, waits):
    _, done = _import(env, _file({"text": "Ann keeps bees"}))
    assert done["imported"] == 1 and not waits  # nothing was sent before these two calls
    path = _last_send(env)
    assert path.name == f"import-last-send-{env[0].eoa_address.lower()}" and path.stat().st_mode & 0o777 == 0o600
    assert abs(int(path.read_text()) / 1000 - time.time()) < 5


def test_only_the_run_waits(env, waits):
    _import(env, _file({"text": "Ann keeps bees"}))
    content = _file({"text": "Ann keeps hens"})
    preview = _run(env, content=content)
    assert not waits and preview["notes"][0] == own_export.NOT_COUNTED_NOTE
    _answer()
    own_export._runs.clear()
    started = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert started["status"] == "running"  # a small file does not wait in the call
    done = _finished(started)
    assert sum(waits) <= 60 and sum(waits) > 50 and done["imported"] == 1
    assert done["notes"][0] == own_export.WAITED_NOTE


def _finished(out):
    """The answer of a run that waited in the background."""
    if out.get("status") != "running":
        return out
    run = next(iter(own_export._runs.values()))
    _wait(run)
    time.sleep(0.05)  # the lock is released after the run
    return own_export.status_of(run.import_id, CONV)


def _yes(env):
    own_export._runs.clear()
    preview, done = _import(env, _file({"text": "Ann keeps bees"}))
    return preview, _finished(done)


def test_an_old_send_is_not_waited_for(env, waits):
    _last_send(env).write_text(str(int((time.time() - 61) * 1000)))
    preview, _ = _yes(env)
    assert not waits and own_export.NOT_COUNTED_NOTE not in preview["notes"]


@pytest.mark.parametrize("content", ["soon", "", "-5", str(10**30)])
def test_a_time_that_cannot_be_read_is_waited_for(env, waits, content):
    _last_send(env).write_text(content)
    _yes(env)
    assert 59 < sum(waits) <= 60


def test_a_time_in_the_future_is_waited_for_once(env, waits):
    _last_send(env).write_text(str(int((time.time() + 3600) * 1000)))
    _yes(env)
    assert 59 < sum(waits) <= 60
    assert int(_last_send(env).read_text()) / 1000 <= time.time()


def test_a_send_of_another_program_during_the_wait_is_waited_for(env, waits, monkeypatch):
    path = _last_send(env)
    path.write_text(str(int(time.time() * 1000)))
    sent: list = []

    async def sleep(seconds):
        waits.append(seconds)
        if seconds and len(waits) % 60 == 1:  # another one sends at the start of each wait
            sent.append(1)
            path.write_text(str(int(time.time() * 1000) - 500 * len(sent)))

    monkeypatch.setattr(own_export.asyncio, "sleep", sleep)
    _, done = _yes(env)
    assert len(sent) == own_export.WAIT_ROUNDS
    assert done["error"] == "import_already_running" and env[1] == []
    release = own_export._take_lock(env[0], "x")  # not left locked
    assert release is not None
    release()


def test_no_other_import_sends_during_the_wait(env, waits, monkeypatch):
    _last_send(env).write_text(str(int(time.time() * 1000)))
    taken: list = []

    async def sleep(seconds):
        taken.append(own_export._take_lock(env[0], "x"))

    monkeypatch.setattr(own_export.asyncio, "sleep", sleep)
    _, done = _yes(env)
    assert taken and set(taken) == {None} and done["imported"] == 1


def test_the_account_is_read_after_the_wait(env, waits):
    _yes(env)
    content = _file({"text": "Ann keeps hens"})
    preview = _run(env, content=content)
    _last_send(env).write_text(str(int(time.time() * 1000)))
    real, read_after = env[0].export_all, []

    async def export_all(**kw):
        read_after.append(sum(waits))
        return await real(**kw)

    env[0].export_all = export_all
    own_export._runs.clear()
    _answer()
    _finished(_run(env, content=content, confirm_token=preview["confirm_token"]))
    assert read_after and read_after[0] > 50


def test_a_damaged_time_is_replaced_by_an_old_one(env, waits):
    _last_send(env).write_text("soon")
    assert asyncio.run(own_export._wait_for_last_send(env[0])) is True
    assert own_export._last_send_wait(env[0]) == (0.0, False)


def test_an_account_changed_during_the_wait_stores_nothing(env, waits):
    _last_send(env).write_text(str(int(time.time() * 1000)))
    client, sends, tmp_path = env
    content = _file({"text": "Ann keeps bees"})

    def run(**args):
        return asyncio.run(own_export.import_own_export(
            client, args, CONV, str(tmp_path / "state" / "exports"), still_paired=lambda: False))

    preview = run(content=content)
    _answer()
    own_export._runs.clear()
    out = _finished(run(content=content, confirm_token=preview["confirm_token"]))
    assert out["imported"] == 0 and not out["finished"] and sends == []


def test_the_time_is_written_while_a_send_runs(env, monkeypatch):
    noted: list = []
    monkeypatch.setattr(own_export, "SEND_NOTE_EVERY_S", 0.01)
    monkeypatch.setattr(own_export, "_note_send", lambda client: noted.append(1))

    async def slow(**kw):
        await asyncio.sleep(0.2)
        return "0xhash"

    monkeypatch.setattr(operations, "build_and_send_userop_batch", slow)
    _yes(env)
    assert len(noted) > 4


def test_a_large_import_waits_in_the_background(background, monkeypatch):
    env, gate = background
    gate.set()
    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 1.0)
    _last_send(env).write_text(str(int(time.time() * 1000)))
    started_at = time.monotonic()
    preview, started = _import(env, _many())
    assert time.monotonic() - started_at < 0.9  # neither call waited
    assert preview["notes"][0] == own_export.NOT_COUNTED_NOTE
    assert started["status"] == "running" and started["notes"] == [own_export.WAITED_NOTE] and env[1] == []
    run = next(iter(own_export._runs.values()))
    assert own_export._take_lock(env[0], "x") is None
    _wait(run)
    assert run.answer["imported"] == 30 and run.answer["finished"] and run.answer["status"] == "done"
    assert read_import_state(run.import_id).status == "completed"


def test_a_stop_ends_the_wait(background, monkeypatch):
    env, gate = background
    gate.set()
    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 30.0)
    _last_send(env).write_text(str(int(time.time() * 1000)))
    _import(env, _many())
    run = next(iter(own_export._runs.values()))
    assert own_export.abort(run.import_id, CONV)["aborted"]
    run.task.result(timeout=5)
    time.sleep(0.1)
    assert env[1] == [] and run.answer["imported"] == 0 and run.answer["status"] == "stopped"
    assert read_import_state(run.import_id).status == "aborted"
    release = own_export._take_lock(env[0], "x")
    assert release is not None
    release()


def test_the_time_is_written_after_each_operation(env, monkeypatch):
    events: list = []
    monkeypatch.setattr(own_export, "_note_send", lambda client: events.append("time"))

    async def send(**kw):
        events.append("operation")
        return "0xhash"

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    _yes(env)
    preview = _run(env, content=_many(20))
    _answer()
    events.clear()
    _run(env, content=_many(20), confirm_token=preview["confirm_token"])
    assert events.count("operation") == 2
    assert all(events[i + 1] == "time" for i, e in enumerate(events) if e == "operation") and events[0] == "time"


def test_a_token_of_a_run_that_waited_needs_a_later_message(background, monkeypatch):
    env, gate = background
    gate.set()

    def broken(text):
        raise OSError("no model")

    content = _many()
    preview = _run(env, content=content)
    _answer()
    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 0.2)
    _last_send(env).write_text(str(int(time.time() * 1000)))
    monkeypatch.setattr(own_export, "get_embedding", broken)
    started = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert "It stops if Hermes stops" in started["message"]
    run = next(iter(own_export._runs.values()))
    _wait(run)
    _answer()  # a message before the list was read
    read = own_export.status_of(run.import_id, CONV)
    assert read["error"] == "model_not_loaded"
    monkeypatch.setattr(own_export, "get_embedding", lambda text: None)
    assert _run(env, content=content)["preview"]  # its end was given: the file is looked at anew
    soon = _run(env, content=content, confirm_token=read["confirm_token"], include_sensitive=[1])
    assert soon["error"] == "confirmation_too_soon" and env[1] == []


def test_an_error_of_a_run_that_waited_is_said(background, monkeypatch, caplog):
    env, gate = background
    gate.set()
    content = _many()
    preview = _run(env, content=content)
    _answer()
    monkeypatch.setattr(own_export, "LAST_SEND_WAIT_S", 0.2)
    _last_send(env).write_text(str(int(time.time() * 1000)))
    env[0].export_all = AsyncMock(side_effect=OSError("no answer"))
    _run(env, content=content, confirm_token=preview["confirm_token"])
    run = next(iter(own_export._runs.values()))
    _wait(run)
    answer = own_export.status_of(run.import_id, CONV)
    assert answer["error"] == "no answer" and not answer["finished"] and env[1] == []
    assert "totalreclaw_import_from failed: OSError" in caplog.text


def test_a_left_out_summary_after_an_untyped_entry_is_not_a_repeat(env):
    barred = {"text": "Trip planning", "type": "summary", "metadata": {"key_outcomes": [CARD]}}
    preview = _run(env, content=_entries_file([{"text": "Trip planning"}, barred]))
    assert preview["repeated_in_file"] == 0 and preview["sensitive_left_out"] == 1
    assert preview["to_import"] == 1


def test_a_value_split_over_a_role_and_a_summary_entry(env):
    memory = {"text": "Planned the trip", "type": "summary", "metadata": {"key_outcomes": ["4821"]},
              "entities": [{"name": "Bank", "type": "company", "role": "the PIN code"}]}
    preview = _run(env, content=_file(memory))
    assert preview["sensitive_left_out"] == 1


def test_a_memory_too_large_to_store_is_not_read(env, monkeypatch):
    seen: list = []
    real = pii.check
    monkeypatch.setattr(pii, "check", lambda t: seen.append(len(t)) or real(t))
    out = _run(env, content=_file({"text": "Ann keeps bees", "metadata": {"note": "zzz " * 50000}}))
    assert not seen and out["cannot_be_stored"] == 1 and not out["success"]


def test_a_memory_too_large_to_store_takes_no_place_of_the_limit(env):
    env[0].status = AsyncMock(return_value=BillingStatus("free", 248, 250))
    large = {"text": "Ann keeps wasps", "metadata": {"note": "zzz " * 50000}}
    content = _entries_file([large, {**large, "text": "Ann keeps ants"}, {"text": "Ann keeps bees"},
                             {"text": "Ann keeps hens"}])
    preview, done = _import(env, content)
    assert preview["cannot_be_stored"] == 2 and preview["monthly"]["do_not_fit"] == 0
    assert done["imported"] == 2 and done["cannot_be_stored"] == 2 and done["finished"]


def test_another_program_that_begins_while_the_vectors_are_made_stops_the_first_send(env, monkeypatch):
    """The longest time between the run's start and its first send: only the
    check directly before the send sees it."""
    content = _many(20)
    preview = _run(env, content=content)
    _answer()

    def embed(text):
        _last_send(env).write_text(str(int(time.time() * 1000) - 1))

    monkeypatch.setattr(own_export, "_embed", embed)
    done = _run(env, content=content, confirm_token=preview["confirm_token"])
    assert env[1] == []
    assert done["imported"] == 0 and done["not_stored"] == 0 and done["not_yet_imported"] == 20
    assert "another program is sending an import" in done["message"]


@pytest.mark.parametrize("when", ["after the first write", "before the first write"])
def test_another_program_that_begins_to_send_stops_the_import(env, monkeypatch, when):
    """Any other program (the MCP server, the OpenClaw plugin, a second Hermes)
    shows itself by the same file."""
    real = operations.build_and_send_userop_batch
    theirs = str(int(time.time() * 1000) - 1)

    async def send(**kw):
        result = await real(**kw)
        _last_send(env).write_text(theirs)
        return result

    monkeypatch.setattr(operations, "build_and_send_userop_batch", send)
    preview = _run(env, content=_many(20))
    _answer()
    if when == "before the first write":
        def embed(text):
            _last_send(env).write_text(theirs)

        monkeypatch.setattr(own_export, "get_embedding", embed)
    done = _run(env, content=_many(20), confirm_token=preview["confirm_token"])
    assert len(env[1]) == (1 if when == "after the first write" else 0)
    assert done["not_stored"] == 0 and done["unconfirmed"] == 0
    assert done["imported"] + done["not_yet_imported"] == 20
    assert done["not_yet_imported"] > 0 and not done["finished"]
    assert "another program is sending an import" in done["message"]
    assert _last_send(env).read_text() == theirs  # not written over
