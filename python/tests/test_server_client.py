"""What a service with several vaults needs beyond ``strict=True``: refusing
every confirmation, its own embedding function, and dropping an account.

No test uses the network.
"""
from __future__ import annotations

import asyncio
import gc
import json
import sys
import threading
import weakref

import pytest

from tests.fakes.fake_erc4337 import VirtualClock, World
from tests.test_complete_forget_934 import env  # noqa: F401
from tests.test_strict_client import PHRASE_B, _client, relay  # noqa: F401
from totalreclaw import (
    forget_guard, forget_op, forgotten_confirm, local_files, pii, pin_confirm, relay_login, userop,
)
from totalreclaw.agent import pending_store
from totalreclaw.forget_guard import ForgetLedger
from totalreclaw.imports import own_export
from totalreclaw.local_files import LockBusy

pytestmark = pytest.mark.sign_in

if not relay_login.can_sign():
    pytest.skip("the installed core has no sign-in", allow_module_level=True)

#: A public test vector no other test uses: what other tests left behind is not it.
PHRASE_ONE = "letter advice cage absurd amount doctor acoustic avoid " * 2 + (
    "letter advice cage absurd amount doctor acoustic bless")
SECRET = "my password is hunter2-Xy9!kQ and the api key sk-live_51H8abcdefghijklmnop"


@pytest.fixture(autouse=True)
def _no_account_of_another_test(monkeypatch):
    monkeypatch.setattr(local_files, "_ACCOUNT_FILES", {})
    monkeypatch.setattr(local_files, "_LOCKS", {})
    monkeypatch.setattr(local_files, "_busy_until", {})
    monkeypatch.setattr(local_files, "_WARNED_UNREADABLE", set())
    monkeypatch.setattr(forget_guard, "_UNWRITTEN", {})


@pytest.fixture
def refusing(monkeypatch):
    monkeypatch.setattr(pii, "_refuse_questions", False)
    monkeypatch.setattr(pii, "confirmations", pii.ConfirmationStore())
    monkeypatch.setattr(forgotten_confirm, "confirmations", pii.confirmations)
    monkeypatch.setattr(pin_confirm, "confirmations", pii.ConfirmationStore())
    monkeypatch.setattr(pii, "_extra_stores", [pin_confirm.confirmations])
    return lambda: pii.refuse_all_questions()


def _untouched() -> bool:
    return not any(s._tokens or s._carried for s in (pii.confirmations, pin_confirm.confirmations))


def _says_nothing_happened(notice: dict) -> None:
    assert "confirm_token" not in notice and "confirmation_required" not in notice
    assert notice["message"].startswith(("Nothing was stored", "Nothing was changed"))


def test_sensitive_text_is_refused_and_no_token_is_issued(refusing):
    refusing()
    for allow, token in ((False, None), (True, "abc")):
        _result, notice = pii.screen_explicit(SECRET, allow, token)
        _says_nothing_happened(notice)
        assert notice["refused"] == "sensitive" and notice["stored"] is False
    assert _untouched()


def test_a_token_issued_before_is_not_taken(refusing):
    _result, asked = pii.screen_explicit(SECRET, False)
    pii.note_turn_completed()
    refusing()
    _result, notice = pii.screen_explicit(SECRET, True, asked["confirm_token"])
    _says_nothing_happened(notice)


def test_the_stores_themselves_take_and_keep_nothing(refusing):
    token = pii.confirmations.issue("category", "text")
    other = pin_confirm.confirmations.issue("category", "text")
    refusing()
    assert _untouched()
    assert pii.confirmations.redeem(token, "category", "text") == "no_confirmations"
    assert pin_confirm.confirmations.redeem(other, "category", "text") == "no_confirmations"
    turns = (pii.confirmations._turns, pin_confirm.confirmations._turns)
    pii.note_turn_completed("c")
    pii.note_turn_started("c", "m")
    pii.confirmations.note_turn_completed("c")
    answers = pii.Answers(token, "c")
    answers.given.add(b"x")
    assert answers.redeem(pii.confirmations, "category", "text") == "no_confirmations"
    result: dict = {}
    assert not answers.keep(result) and result == {}
    answers.carry_to(token)
    answers.spend()
    with pytest.raises(RuntimeError):
        pii.confirmations.issue("category", "text")
    assert _untouched() and (pii.confirmations._turns, pin_confirm.confirmations._turns) == turns


async def test_an_import_of_our_own_export_is_refused(refusing):
    refusing()
    answer = await own_export.import_own_export(object(), {}, None, "/nowhere")
    assert "no_confirmations" in json.dumps(answer)


@pytest.mark.parametrize("action", ["forget", "unpin", "retype", "set_scope", "remember"])
def test_a_change_of_a_pinned_memory_is_refused(refusing, action):
    refusing()
    for token in (None, "abc"):
        notice = pin_confirm.confirm_or_notice(action, "id-1", "id-1", token)
        _says_nothing_happened(notice)
        assert notice["refused"] == f"pinned_{action}" and notice["fact_id"] == "id-1"
    assert _untouched()


async def test_restating_a_forgotten_fact_is_refused(refusing, tmp_path):
    refusing()
    ledger = ForgetLedger.for_owner("0x" + "1" * 40, b"\x01" * 32, tmp_path)
    ledger.record("id-1", "I am allergic to peanuts", None)
    client = type("C", (), {"forget_ledger": ledger})()
    for token in (None, "abc"):
        notice = await forgotten_confirm.forgotten_notice(
            client, "I am allergic to peanuts", None, token)
        _says_nothing_happened(notice)
        assert notice["refused"] == "restates_forgotten" and "restates" not in notice
        notice = forgotten_confirm.request_notice("forget that I like tea", token)
        assert "confirm_token" not in notice and notice["stored"] is False
        assert notice["message"].startswith("Nothing was stored")
    assert _untouched()


async def test_a_forget_uses_the_embedding_function_of_its_caller(monkeypatch):
    stuck = asyncio.Event()

    async def hangs(text):
        await stuck.wait()

    async def works(text):
        return [0.5, 0.5]

    monkeypatch.setattr(forget_op, "_embed_call", None)
    monkeypatch.setattr(forget_op, "_EMBED_TIMEOUT_S", 0.2)
    slow = asyncio.ensure_future(forget_op._embed_forgotten("a", hangs))
    await asyncio.sleep(0)
    assert await forget_op._embed_forgotten("b", works) == [0.5, 0.5]
    assert await slow is None and forget_op._embed_call is None


async def test_complete_forget_passes_the_function_on(relay, monkeypatch, tmp_path):
    seen = {}

    async def fake(client, fact_id, *, confirm_pinned=None, embed=None):
        seen["embed"] = embed
        return {}

    monkeypatch.setattr(forget_op, "_forget", fake)
    client = _client(relay, tmp_path)

    async def mine(text):
        return None

    await client.complete_forget("00000000-0000-0000-0000-000000000000", embed=mine)
    assert seen["embed"] is mine


# ── drop_account ──────────────────────────────────────────────────────────


def _strings(value, seen: set):
    if isinstance(value, (str, bytes)):
        yield value if isinstance(value, str) else value.hex()
        return
    if id(value) in seen:
        return
    seen.add(id(value))
    if isinstance(value, (dict, weakref.WeakKeyDictionary)):
        for k, v in list(value.items()):
            yield from _strings(k, seen)
            yield from _strings(v, seen)
    elif isinstance(value, (list, tuple, set, frozenset)):
        for item in list(value):
            yield from _strings(item, seen)
    elif type(value).__module__.startswith("totalreclaw") and not isinstance(value, type):
        yield from _strings(getattr(value, "__dict__", {}), seen)
    elif type(value).__name__ in ("PosixPath", "Path"):
        yield str(value)


def _left_in_modules(*needles: str) -> list:
    found, seen = [], set()
    for name, module in list(sys.modules.items()):
        if name != "totalreclaw" and not name.startswith("totalreclaw."):
            continue
        for attr, value in list(vars(module).items()):
            if attr.startswith("__"):
                continue
            for text in _strings(value, seen):
                found += [(name, attr, n) for n in needles if n.lower() in text.lower()]
    return found


async def _use(client) -> None:
    await client.resolve_address()
    await client.remember("I moved to Lisbon", importance=7)
    await client.remember_batch([{"text": "I like tea", "importance": 7}])
    await client.recall("tea", query_embedding=[0.1] * 640)

    async def embed(text):
        return None

    await client.complete_forget("00000000-0000-0000-0000-000000000000", embed=embed)
    client.forget_ledger.record("00000000-0000-0000-0000-000000000001", "gone", None)
    await client.export_all()
    queue = client.pending_store
    queue.add([{"text": "queued", "importance": 7, "fact_type": "claim"}], reason="write_failed")
    queue.finish(queue.take(5))
    queue.take_given_up_notice()


async def test_after_close_and_drop_account_nothing_of_the_vault_is_left(
    relay, monkeypatch, tmp_path
):
    world = World()
    VirtualClock(monkeypatch, world)
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: None)
    one = _client(relay, tmp_path / "one", PHRASE_ONE)
    two = _client(relay, tmp_path / "two", PHRASE_B)
    await _use(one)
    await _use(two)
    mine = (one.wallet_address[2:], one._eoa_address[2:], str(tmp_path / "one"), "tra_stg_1")
    theirs = two.wallet_address[2:]
    assert _left_in_modules(*mine), "the scan finds what is there before"

    if userop.pending_records(one.wallet_address):  # accepted and not yet seen on chain
        await userop.settle_pending_writes(
            one.wallet_address, one._relay.relay_url, one._relay.auth, one.wallet_address, 100)
    await one.close()
    userop.drop_account(one.wallet_address)
    del one
    gc.collect()

    assert _left_in_modules(*mine) == []
    assert _left_in_modules(theirs), "the other account is untouched"


async def test_drop_account_refuses_while_a_write_is_open(relay, tmp_path):
    client = _client(relay, tmp_path)
    account = client.wallet_address
    lock = await userop._get_sender_lock(account)
    async with lock:
        with pytest.raises(userop.AccountNotSettledError):
            userop.drop_account(account)
    userop._park(account, [userop._Attempt("0x1", 1, 1, False)], ["f"], None)
    with pytest.raises(userop.AccountNotSettledError):
        userop.drop_account(account.upper().replace("0X", "0x"))
    assert userop.pending_records(account)
    userop._pending.clear()
    userop.drop_account(account)


async def test_drop_account_refuses_while_a_forget_is_not_saved(relay, monkeypatch, tmp_path):
    client = _client(relay, tmp_path)
    ledger = client.forget_ledger

    def busy():
        raise LockBusy("busy")

    with monkeypatch.context() as patched:
        patched.setattr(ledger._file, "lock", busy)
        ledger.record("id-1", "gone", None)
        assert ledger.unsaved
        with pytest.raises(userop.AccountNotSettledError):
            userop.drop_account(client.wallet_address)
    assert ledger.entries() and not ledger.unsaved
    userop.drop_account(client.wallet_address)


async def test_a_batch_over_the_quota_names_what_was_sent_before(relay, monkeypatch, tmp_path):
    from totalreclaw import client as client_module
    from totalreclaw.client import batch_outcome_flags
    from tests.test_write_quota_747 import _quota_error

    client = _client(relay, tmp_path)
    groups = []

    async def store(*, facts, **_kw):
        groups.append(facts)
        if len(groups) == 1:
            raise userop.UserOpAmbiguousError("sent", fact_ids=["f0"], hashes=["0x1"])
        raise _quota_error()

    async def one_by_one(operation, facts, *_a, **_kw):
        errors = []
        for fact in facts:
            try:
                await operation([fact])
            except Exception as e:  # noqa: BLE001
                errors.append(str(e))
        return [], errors

    monkeypatch.setattr(client_module, "store_fact_batch", store)
    monkeypatch.setattr(client_module, "group_and_store_adaptive", one_by_one)
    with pytest.raises(client_module.RelayWriteQuotaExceeded) as caught:
        await client.remember_batch([{"text": "one"}, {"text": "two"}])
    _unsent, maybe = batch_outcome_flags(caught.value)
    assert [(op["indices"], op["fact_ids"]) for op in maybe] == [([0], ["f0"])]


async def test_drop_account_refuses_while_a_forget_or_a_file_is_in_use(relay, tmp_path):
    client = _client(relay, tmp_path)
    account = client.wallet_address
    lock = forget_op._ACCOUNT_LOCKS.setdefault(account, threading.Lock())
    with lock:
        with pytest.raises(userop.AccountNotSettledError):
            userop.drop_account(account)
    ledger = client.forget_ledger
    held, release = threading.Event(), threading.Event()

    def hold() -> None:
        with ledger._file.lock():
            held.set()
            release.wait(10)

    thread = threading.Thread(target=hold)
    thread.start()
    try:
        assert held.wait(10)
        with pytest.raises(userop.AccountNotSettledError):
            userop.drop_account(account)
        assert local_files.account_files(account), "a refusal removes nothing"
    finally:
        release.set()
        thread.join(10)
    userop.drop_account(account)
    assert not local_files.account_files(account)


async def test_drop_account_refuses_while_a_queued_fact_is_not_saved(relay, monkeypatch, tmp_path):
    client = _client(relay, tmp_path)
    queue = client.pending_store
    monkeypatch.setattr(pending_store, "_UNWRITTEN", {str(queue.path): [{"fact": {}}]})
    with pytest.raises(userop.AccountNotSettledError):
        userop.drop_account(client.wallet_address)


async def test_a_write_given_up_as_stale_does_not_keep_an_account(relay, monkeypatch, tmp_path):
    client = _client(relay, tmp_path)
    account = client.wallet_address
    monkeypatch.setattr(userop, "_now", lambda: 1000.0)
    record = userop._park(account, [userop._Attempt("0x1", 1, 1, False)], ["f"], None)
    userop._pending.clear()
    userop._stale[account] = [record]
    with pytest.raises(userop.AccountNotSettledError):
        userop.drop_account(account)
    monkeypatch.setattr(userop, "_now", lambda: 1001.0 + userop.STALE_MAX_AGE_S)
    userop.drop_account(account)
    assert not userop.pending_records(account)


async def test_giving_up_removes_open_writes_and_lets_the_client_go(relay, monkeypatch, tmp_path):
    client = _client(relay, tmp_path)
    account = client.wallet_address
    monkeypatch.setattr(userop, "_now", lambda: 1000.0)
    old = userop._park(account, [userop._Attempt("0x1", 1, 1, False)], ["f"], client._relay.close)
    userop._pending.clear()
    userop._stale[account] = [old]
    userop._park(account, [userop._Attempt("0x2", 2, 1, False)], ["g"], client._relay.close)
    with pytest.raises(userop.AccountNotSettledError):
        userop.drop_account(account)
    held = weakref.ref(client._relay)
    await client.close()
    assert userop.drop_account(account, give_up=True) == "a last write may still land"
    assert not userop.pending_records(account)
    del client, old
    gc.collect()
    assert held() is None


async def test_giving_up_also_drops_what_is_not_saved(relay, monkeypatch, tmp_path):
    client = _client(relay, tmp_path)
    queue = client.pending_store
    monkeypatch.setattr(pending_store, "_UNWRITTEN", {str(queue.path): [{"fact": {}}]})
    said = userop.drop_account(client.wallet_address, give_up=True)
    assert "not saved" in said and "may still land" not in said
    assert not pending_store._UNWRITTEN
    assert userop.drop_account(client.wallet_address, give_up=True) is None


async def test_giving_up_does_not_cut_off_a_running_call(relay, tmp_path):
    client = _client(relay, tmp_path)
    lock = await userop._get_sender_lock(client.wallet_address)
    async with lock:
        with pytest.raises(userop.AccountNotSettledError):
            userop.drop_account(client.wallet_address, give_up=True)


async def test_a_forget_embeds_with_the_function_of_its_caller(env):  # noqa: F811
    state, client, vault = env
    fact = vault.add("I am allergic to peanuts", embedding=False)
    vault.crystal("We talked about food. I am allergic to peanuts. Then about Porto.")
    asked: list = []

    async def embed(text):
        asked.append(text)
        return None

    result = await client.complete_forget(fact, embed=embed)
    assert result["deleted"] and "I am allergic to peanuts" in asked
    assert len(asked) == 2, "the fact, and the summary written without it"
