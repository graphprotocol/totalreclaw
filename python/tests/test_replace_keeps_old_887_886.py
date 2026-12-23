"""A replacement removes the old fact only after the new one is confirmed
(#887), and the built-in memory mirror never removes a pinned fact (#886).

The real ``TotalReclaw`` client and write ledger run on the fake ERC-4337 world
with a virtual clock. The relay, the subgraph and the embedding model are not
touched.
"""
from __future__ import annotations

import base64
import json
import logging
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

import totalreclaw.userop as userop
from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.client import BatchStoreError, TotalReclaw
from totalreclaw.crypto import decrypt, derive_keys_from_mnemonic
from totalreclaw.fact_ids import FactNotFoundError, FactUnreadableError
from totalreclaw.hermes import memory_provider as mp
from totalreclaw.hermes import memory_reconcile as mr
from totalreclaw.hermes import tools
from totalreclaw.operations import get_fact_pin_status
from totalreclaw.reranker import RerankerResult
from totalreclaw.write_gate import RecentWriteLedger, ledger_for
from tests.fakes.fake_erc4337 import VirtualClock, World
from tests.test_callers_maybe_stored_646_650 import SA, TEST_MNEMONIC, _deploy
from tests.test_lifecycle_pin_guard import OTHER_ID, _make_state_and_client, _run
from totalreclaw.agent.extraction import ExtractedFact

OLD_ID = "22222222-2222-4222-8222-222222222222"
OLD_LINE = "User lives in Lisbon and works at Acme."
NEW_LINE = "User lives in Porto and works at Acme."

#: How the replacement's UserOp fails to land.
NOT_LANDED = {
    "never_mines": {"mine_delay": 100_000},
    "dropped": {"drop_next": 99},
}


@pytest.fixture
def stack(monkeypatch, tmp_path):
    home = tmp_path / "hermes"
    (home / "memories").mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / "state"))
    w = World()
    VirtualClock(monkeypatch, w)
    _deploy(w)
    client = TotalReclaw(mnemonic=TEST_MNEMONIC, wallet_address=SA)
    client._ensure_address = AsyncMock()
    client._ensure_registered = AsyncMock()
    client._ensure_chain_id = AsyncMock(return_value=100)
    client._chain_id_resolved = True
    client._chain_id = 100
    client._relay._relay_url = "http://relay.test"
    client.recall = AsyncMock(return_value=[RerankerResult(id=OLD_ID, text=OLD_LINE, cosine_sim=0.9)])
    client.fetch_recent_facts = AsyncMock(return_value=[])
    client.forget = AsyncMock(return_value={"success": True, "fact_id": OLD_ID})
    client.get_fact_pin_status = AsyncMock(return_value=False)
    client.fact_removed = AsyncMock(return_value=False)
    client.get_fact_state = AsyncMock(
        side_effect=lambda fid: {"active": fid == OLD_ID, "pinned": False}
    )
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: None)
    state = MagicMock()
    state.get_client.return_value = client
    state.is_configured.return_value = True
    state.manual_remember_is_dup_of_pending.return_value = False
    return w, client, state


def _configure(w: World, settings: dict) -> None:
    for key, value in settings.items():
        setattr(w, key, value)


def _mirror_replace(state) -> None:
    provider = mp.TotalReclawMemoryProvider(state)
    provider.on_memory_write("replace", "user", NEW_LINE, metadata={"previous_content": OLD_LINE})
    assert mp._MIRROR_WORKER.drain(timeout=30.0)


# -- #887: the old fact stays until the new one is confirmed -------------------


@pytest.mark.parametrize("fate", sorted(NOT_LANDED))
def test_mirror_replace_keeps_the_old_fact_until_the_new_one_lands(stack, fate):
    w, client, state = stack
    _configure(w, NOT_LANDED[fate])
    _mirror_replace(state)
    assert w.send_count >= 1, "the new entry was sent"
    client.forget.assert_not_awaited()


def test_mirror_replace_retry_while_unconfirmed_still_keeps_the_old_fact(stack):
    """The next pass finds the new text in the recent-write ledger. That is not
    a confirmation."""
    w, client, state = stack
    w.mine_delay = 100_000
    _mirror_replace(state)
    _mirror_replace(state)
    client.forget.assert_not_awaited()


def test_mirror_replace_removes_the_old_fact_once_the_new_one_landed(stack):
    w, client, state = stack
    _mirror_replace(state)
    assert w.op_count_executed(SA) == 1
    client.forget.assert_awaited_once()
    assert client.forget.await_args.args == (OLD_ID,)


@pytest.mark.asyncio
@pytest.mark.parametrize("fate", sorted(NOT_LANDED))
async def test_remember_replaces_keeps_the_old_fact_until_the_new_one_lands(stack, fate):
    w, client, state = stack
    _configure(w, NOT_LANDED[fate])
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    client.forget.assert_not_awaited()
    assert out.get("stored") is not True and "replaced_fact_id" not in out


@pytest.mark.asyncio
async def test_remember_replaces_removes_the_old_fact_once_the_new_one_landed(stack):
    w, client, state = stack
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    assert out["stored"] is True and out["replaced_fact_id"] == OLD_ID
    client.forget.assert_awaited_once()


def test_auto_update_keeps_the_old_fact_when_the_batch_is_not_confirmed():
    """The auto-extraction UPDATE already waits for the batch receipt; pin it."""
    state, client = _make_state_and_client(lambda fact_id: False)
    client.remember_batch = AsyncMock(
        side_effect=BatchStoreError("not confirmed", [None])
    )
    facts = [
        ExtractedFact(text="Home city is Porto", type="claim", importance=8,
                      action="UPDATE", existing_fact_id=OTHER_ID, source="user"),
    ]
    assert _run(state, facts) == []
    client.forget.assert_not_awaited()


# -- #886: a pin wins over a built-in memory edit ------------------------------

PIN_STATES = {
    "pinned": {"return_value": True},
    "undecryptable": {"side_effect": FactUnreadableError()},
}


@pytest.mark.parametrize("pin", sorted(PIN_STATES))
def test_mirror_replace_never_removes_a_pinned_fact(stack, caplog, pin):
    caplog.set_level(logging.INFO, logger="totalreclaw")
    w, client, state = stack
    client.get_fact_pin_status = AsyncMock(**PIN_STATES[pin])
    _mirror_replace(state)
    client.forget.assert_not_awaited()
    assert w.op_count_executed(SA) == 1, "the new line is stored as its own fact"
    conflict = [r.getMessage() for r in caplog.records if "kept" in r.getMessage() and OLD_ID in r.getMessage()]
    assert conflict, "the conflict is logged with the id"
    assert "Lisbon" not in caplog.text and "Porto" not in caplog.text


@pytest.mark.parametrize("pin", sorted(PIN_STATES))
def test_reconcile_never_removes_a_pinned_fact_and_does_not_retry(stack, pin):
    w, client, state = stack
    client.get_fact_pin_status = AsyncMock(**PIN_STATES[pin])
    client.find_duplicate_texts = AsyncMock(side_effect=lambda texts: [True for _ in texts])
    user = Path(mr._hermes_home()) / "memories" / "USER.md"
    user.write_text(OLD_LINE, encoding="utf-8")
    mr.reconcile(state, force=True)
    user.write_text(NEW_LINE, encoding="utf-8")
    summary = mr.reconcile(state, force=True)
    client.forget.assert_not_awaited()
    assert summary["changed"] == 1 and summary["deferred"] == 0 and summary["forgotten"] == 0
    assert mr.snapshot_for(state).has("user", NEW_LINE)


def test_mirror_replace_retries_the_forget_once_the_vault_shows_the_new_one(stack):
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    client.forget = AsyncMock(side_effect=[RuntimeError("relay down"), {"success": True, "fact_id": OLD_ID}])
    _mirror_replace(state)
    _mirror_replace(state)
    assert w.op_count_executed(SA) == 1, "the new entry is not written twice"
    assert client.forget.await_count == 2


# -- unknown pin state: not indexed or unread is retried, undecryptable is not -


def _index(client, indexed: set) -> None:
    """A subgraph that knows only the ids in ``indexed``."""

    async def pin_status(fid):
        if fid not in indexed:
            raise FactNotFoundError()
        return False

    async def fact_state(fid):
        return {"active": fid in indexed, "pinned": False}

    client.get_fact_pin_status = AsyncMock(side_effect=pin_status)
    client.get_fact_state = AsyncMock(side_effect=fact_state)


def _user_file() -> Path:
    return Path(mr._hermes_home()) / "memories" / "USER.md"


def test_two_edits_within_the_indexing_time_remove_the_first_text_later(stack):
    w, client, state = stack
    client.recall = AsyncMock(return_value=[])  # nothing is indexed yet
    indexed: set = set()
    _index(client, indexed)
    provider = mp.TotalReclawMemoryProvider(state)
    _user_file().write_text("", encoding="utf-8")
    mr.reconcile(state, force=True)

    _user_file().write_text(OLD_LINE, encoding="utf-8")
    provider.on_memory_write("add", "user", OLD_LINE)
    assert mp._MIRROR_WORKER.drain(timeout=30.0)
    (first,) = [c["id"] for c in ledger_for(client).candidates()]
    _user_file().write_text(NEW_LINE, encoding="utf-8")
    _mirror_replace(state)
    client.forget.assert_not_awaited()

    indexed.update(c["id"] for c in ledger_for(client).candidates())
    summary = mr.reconcile(state, force=True)
    client.forget.assert_awaited_once()
    assert client.forget.await_args.args == (first,)
    assert summary["changed"] == 1 and summary["deferred"] == 0


def _reconciled_edit(state) -> None:
    _user_file().write_text(OLD_LINE, encoding="utf-8")
    mr.reconcile(state, force=True)
    _user_file().write_text(NEW_LINE, encoding="utf-8")


def test_a_fact_that_never_appears_stops_being_retried(stack, caplog):
    w, client, state = stack
    caplog.set_level(logging.INFO, logger="totalreclaw")
    client.find_duplicate_texts = AsyncMock(side_effect=lambda t: [True for _ in t])
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    client.get_fact_pin_status = AsyncMock(side_effect=FactNotFoundError())
    _reconciled_edit(state)
    for _ in range(mp.MIRROR_NOT_FOUND_LIMIT - 1):
        assert mr.reconcile(state, force=True)["deferred"] == 1
    assert mr.reconcile(state, force=True)["deferred"] == 0
    assert mr.snapshot_for(state).has("user", NEW_LINE)
    client.forget.assert_not_awaited()
    assert any("giving up" in r.getMessage() and OLD_ID in r.getMessage() for r in caplog.records)


def test_a_failed_read_is_retried_without_a_limit(stack):
    w, client, state = stack
    client.find_duplicate_texts = AsyncMock(side_effect=lambda t: [True for _ in t])
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    client.get_fact_pin_status = AsyncMock(side_effect=RuntimeError("relay down"))
    _reconciled_edit(state)
    for _ in range(mp.MIRROR_NOT_FOUND_LIMIT + 2):
        assert mr.reconcile(state, force=True)["deferred"] == 1
    client.get_fact_pin_status = AsyncMock(return_value=False)
    assert mr.reconcile(state, force=True)["changed"] == 1
    client.forget.assert_awaited_once()


def test_mirror_replace_with_a_failed_lookup_is_retried(stack):
    w, client, state = stack
    _user_file().write_text(OLD_LINE, encoding="utf-8")
    mr.reconcile(state, force=True)
    found = client.recall
    client.recall = AsyncMock(side_effect=RuntimeError("reads down"))
    _user_file().write_text(NEW_LINE, encoding="utf-8")
    _mirror_replace(state)
    assert not mr.snapshot_for(state).has("user", NEW_LINE), "left for the next pass"
    client.recall = found
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    mr.reconcile(state, force=True)
    client.forget.assert_awaited_once()


# -- a new line that is never stored keeps the old memory (audit H1) -----------


def _forgotten(monkeypatch) -> None:
    monkeypatch.setattr(
        "totalreclaw.agent.lifecycle._restates_forgotten",
        lambda text, *a, **k: "forgotten" if "Porto" in text else None,
    )


def test_mirror_replace_keeps_the_old_fact_when_the_new_line_was_forgotten(stack, caplog, monkeypatch):
    caplog.set_level(logging.INFO, logger="totalreclaw")
    w, client, state = stack
    _forgotten(monkeypatch)
    _user_file().write_text(OLD_LINE, encoding="utf-8")
    mr.reconcile(state, force=True)
    _user_file().write_text(NEW_LINE, encoding="utf-8")
    _mirror_replace(state)
    assert w.send_count == 0
    client.forget.assert_not_awaited()
    assert mr.snapshot_for(state).has("user", NEW_LINE), "nothing to retry"
    assert any("forgotten memory" in r.getMessage() and OLD_ID in r.getMessage() for r in caplog.records)
    assert "Lisbon" not in caplog.text and "Porto" not in caplog.text


def test_reconcile_keeps_the_old_fact_when_the_new_line_was_forgotten(stack, monkeypatch):
    w, client, state = stack
    _forgotten(monkeypatch)
    client.find_duplicate_texts = AsyncMock(side_effect=lambda t: [True for _ in t])
    _reconciled_edit(state)
    summary = mr.reconcile(state, force=True)
    assert w.send_count == 0
    client.forget.assert_not_awaited()
    assert summary["deferred"] == 0 and summary["forgotten"] == 0 and summary["changed"] == 0
    assert mr.snapshot_for(state).has("user", NEW_LINE)


# -- recent writes match the old line by exact text only (audit M1) ------------


def test_a_newer_similar_write_is_not_taken_for_the_old_line(stack, monkeypatch):
    w, client, state = stack
    monkeypatch.setattr("totalreclaw.embedding.get_embedding", lambda t: [1.0, 0.0])
    client.recall = AsyncMock(return_value=[])
    ledger_for(client).record("newer-id", OLD_LINE + " Since May.", [1.0, 0.0])
    assert mp._find_mirrored_facts(state, OLD_LINE) == []
    ledger_for(client).record("same-id", OLD_LINE, [1.0, 0.0])
    assert mp._find_mirrored_facts(state, OLD_LINE) == ["same-id"]


# -- "already stored" counts only once the vault shows it (audit M2) -----------


def test_a_not_found_write_in_the_ledger_is_not_taken_as_stored(stack):
    w, client, state = stack
    w.mine_delay = 100_000
    _mirror_replace(state)
    w.status_lies = {"*": 1000}  # the bundler no longer knows the op
    w.advance(3600)
    _mirror_replace(state)
    client.get_fact_state.assert_awaited()
    client.forget.assert_not_awaited()


def test_a_failed_vault_read_is_not_taken_as_stored(stack):
    w, client, state = stack
    ledger_for(client).note_copy([OLD_ID], NEW_LINE, "landed-id")
    client.get_fact_state = AsyncMock(side_effect=RuntimeError("reads down"))
    _mirror_replace(state)
    client.get_fact_state.assert_awaited()
    client.forget.assert_not_awaited()


# -- an unconfirmed ``replaces`` (audit L3) ------------------------------------


def _assert_kept_and_unconfirmed(out: dict) -> None:
    assert out["unconfirmed"] is True and out["replaced"] is False and out["stored"] is False
    assert "already_stored" not in out and "replaced_fact_id" not in out
    assert OLD_ID in out["reason"] and "was kept" in out["reason"]


@pytest.mark.asyncio
async def test_unconfirmed_replaces_names_the_old_id_and_a_repeat_finishes_it(stack):
    w, client, state = stack
    w.mine_delay = 100_000
    args = {"text": NEW_LINE, "replaces": OLD_ID}
    first = json.loads(await tools.remember(args, state))
    assert first["unconfirmed"] is True and OLD_ID in first["reason"]
    assert "totalreclaw_remember again" in first["reason"] and "totalreclaw_forget" not in first["reason"]
    new_id = first["fact_id"]
    w.advance(200_000)
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    again = json.loads(await tools.remember(args, state))
    assert again["already_stored"] is True and again["fact_id"] == new_id
    assert again["replaced_fact_id"] == OLD_ID
    client.forget.assert_awaited_once()


@pytest.mark.asyncio
async def test_already_stored_with_replaces_keeps_the_old_fact_until_the_vault_shows_the_new(stack):
    w, client, state = stack
    ledger_for(client).note_copy([OLD_ID], NEW_LINE, "landing-id")
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    _assert_kept_and_unconfirmed(out)
    client.forget.assert_not_awaited()


@pytest.mark.asyncio
async def test_already_stored_with_replaces_and_a_failed_vault_read_removes_nothing(stack):
    w, client, state = stack
    ledger_for(client).note_copy([OLD_ID], NEW_LINE, "landed-id")
    client.get_fact_state = AsyncMock(
        side_effect=[{"active": True, "pinned": False}, RuntimeError("reads down")]
    )
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    _assert_kept_and_unconfirmed(out)
    assert client.get_fact_state.await_count == 2
    client.forget.assert_not_awaited()


# -- the real decrypt failure (audit L4) ---------------------------------------


@pytest.mark.asyncio
async def test_an_undecryptable_row_raises_the_typed_error():
    keys = derive_keys_from_mnemonic(TEST_MNEMONIC)
    relay = AsyncMock()
    relay.query_subgraph.return_value = {"data": {"facts": [
        {"id": OLD_ID, "owner": SA, "isActive": True, "encryptedBlob": "0x" + "11" * 64}
    ]}}
    with pytest.raises(FactUnreadableError):
        await get_fact_pin_status(OLD_ID, keys, SA, relay)


# -- second review of #964 ------------------------------------------------------


@pytest.mark.asyncio
async def test_a_lost_replacement_is_not_sent_again_behind_the_caller(stack):
    """The caller was told "unconfirmed" and repeats the write itself: a re-send
    as well would store the new text twice."""
    w, client, state = stack
    w.bundle_delay = 1000          # accepted, still unmined when the call gives up
    args = {"text": NEW_LINE, "replaces": OLD_ID}
    assert json.loads(await tools.remember(args, state))["unconfirmed"] is True
    # Another op takes the nonce: ours is proven lost for good.
    w.inject_foreign(SA, w.acct(SA).nonce_history[-1][1], fee_mult=1.5)
    w.bundle_delay = 1
    w.advance(30)
    sends = w.send_count
    await client.settle_pending_writes()
    assert w.send_count == sends, "nothing is sent without the caller"
    assert ledger_for(client).candidates() == [], "lost for good: the ledger lets it go"
    again = json.loads(await tools.remember(args, state))
    assert again["stored"] is True and again["replaced_fact_id"] == OLD_ID
    mine = [p for p in w.executed_payloads if not p.startswith(b"foreign")]
    assert len(mine) == 1, "the new text is stored once"


@pytest.mark.asyncio
async def test_repeating_replaces_before_it_lands_says_unconfirmed(stack):
    w, client, state = stack
    w.mine_delay = 100_000
    args = {"text": NEW_LINE, "replaces": f"{SA.lower()}:{OLD_ID}"}
    await tools.remember(args, state)
    w.status_lies = {"*": 1000}    # the bundler no longer knows the op
    w.advance(3600)
    again = json.loads(await tools.remember(args, state))
    _assert_kept_and_unconfirmed(again)
    assert f"{SA.lower()}:" not in again["reason"], "the payload id, not the id as typed"
    client.forget.assert_not_awaited()


@pytest.mark.asyncio
async def test_the_repeat_that_removes_the_old_fact_protects_the_new_one(stack, monkeypatch):
    w, client, state = stack
    curated: list = []
    monkeypatch.setattr(tools, "_record_curated", lambda fid, why: curated.append((fid, why)))
    ledger_for(client).note_copy([OLD_ID], NEW_LINE, "third-id")
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    assert out["fact_id"] == "third-id" and out["replaced_fact_id"] == OLD_ID
    assert curated == [("third-id", "replaces")]
    assert w.send_count == 0, "the text is already in the vault"


@pytest.mark.asyncio
async def test_a_used_pin_confirmation_does_not_cover_the_repeat(stack):
    from totalreclaw import pii

    w, client, state = stack
    w.mine_delay = 100_000
    client.get_fact_state = AsyncMock(
        side_effect=lambda fid: {"active": fid == OLD_ID, "pinned": fid == OLD_ID}
    )
    args = {"text": NEW_LINE, "replaces": OLD_ID}
    token = json.loads(await tools.remember(args, state))["confirm_token"]
    pii.note_turn_completed()       # the user answered in a later turn
    first = json.loads(await tools.remember({**args, "confirm_token": token}, state))
    assert first.get("unconfirmed") is True, first
    w.status_lies = {"*": 1000}    # the bundler no longer knows the op
    w.advance(3600)
    again = json.loads(await tools.remember({**args, "confirm_token": token}, state))
    assert again["confirm_token"] != token, "asked again"
    client.forget.assert_not_awaited()


@pytest.mark.parametrize("block", ["agent_self_directive", "sensitive"])
def test_reconcile_does_not_retry_a_blocked_line_for_ever(stack, monkeypatch, block):
    w, client, state = stack
    if block == "sensitive":
        real = tools.screen_explicit
        monkeypatch.setattr(tools, "screen_explicit", lambda text, *a, **k: (
            (None, {"stored": False, "blocked": "sensitive"}) if "Porto" in text else real(text, *a, **k)))
    else:
        monkeypatch.setattr(tools, "_is_likely_agent_self_directive", lambda text: "Porto" in text)
    client.find_duplicate_texts = AsyncMock(side_effect=lambda t: [True for _ in t])
    _reconciled_edit(state)
    summary = mr.reconcile(state, force=True)
    assert w.send_count == 0
    client.forget.assert_not_awaited()
    assert summary["deferred"] == 0 and summary["changed"] == 0
    assert mr.snapshot_for(state).has("user", NEW_LINE)


def _forget_answers(monkeypatch, answers: dict) -> None:
    async def forget(args, state, **kwargs):
        queue = answers[args["fact_id"]]
        return json.dumps(queue.pop(0) if len(queue) > 1 else queue[0])

    monkeypatch.setattr(tools, "forget", forget)


def test_two_copies_that_reach_the_limit_apart_stop_being_retried(stack, monkeypatch):
    _, _, state = stack
    gone = {"not_found": True, "deleted": False, "error": "not found"}
    _forget_answers(monkeypatch, {"a": [gone], "b": [{"error": "reads down"}, gone]})
    failed = [mp._mirror_forget(state, ["a", "b"])[1] for _ in range(12)]
    assert failed[mp.MIRROR_NOT_FOUND_LIMIT:] == [0] * (12 - mp.MIRROR_NOT_FOUND_LIMIT)


def test_a_forget_that_succeeds_drops_its_not_found_count(stack, monkeypatch):
    _, client, state = stack
    gone = {"not_found": True, "deleted": False, "error": "not found"}
    _forget_answers(monkeypatch, {"a": [gone, {"deleted": True}]})
    mp._mirror_forget(state, ["a"])
    mp._mirror_forget(state, ["a"])
    assert "a" not in mp._NOT_FOUND.get(client, {})


def test_counting_not_found_needs_no_client(stack, monkeypatch):
    _, _, state = stack
    state.get_client.return_value = None
    _forget_answers(monkeypatch, {"a": [{"not_found": True, "deleted": False, "error": "x"}]})
    assert mp._mirror_forget(state, ["a"]) == (0, 1)


def test_a_fact_about_c_sharp_is_not_taken_for_one_about_c_plus_plus(stack):
    _, client, state = stack
    client.recall = AsyncMock(return_value=[])
    ledger_for(client).record("sharp-id", "User prefers C#", None)
    assert mp._find_mirrored_facts(state, "User prefers C++") == []
    assert mp._find_mirrored_facts(state, "User prefers C#.") == ["sharp-id"]


# -- going back while the removal of the old value is unknown ------------------


def _fields(blob: bytes) -> dict:
    """Protobuf fields of one fact payload."""
    i, out = 0, {}

    def varint() -> int:
        nonlocal i
        number = shift = 0
        while True:
            byte = blob[i]
            i += 1
            number |= (byte & 127) << shift
            shift += 7
            if byte < 128:
                return number

    while i < len(blob):
        key = varint()
        field, kind = key >> 3, key & 7
        if kind == 0:
            value = varint()
        elif kind == 1:
            value, i = blob[i:i + 8], i + 8
        else:
            size = varint()
            value, i = blob[i:i + size], i + size
        out[field] = value
    return out


def _vault(w: World, key: bytes, lag: float) -> dict[str, str]:
    """Active facts as a subgraph that is ``lag`` seconds behind shows them."""
    w.tick()
    facts: dict[str, str] = {}
    ops = sorted(
        (o for o in w.ops.values()
         if o.status == "included" and o.success and o.owner == "ours"
         and o.mined_t + lag <= w.now()),
        key=lambda o: (o.mined_t, o.nonce),
    )
    for op in ops:
        for payload in op.payloads:
            f = _fields(payload)
            fact_id = f[1].decode()
            if f.get(6) in (None, 0, bytes(8)):   # decayScore 0: a tombstone
                facts.pop(fact_id, None)
            else:
                blob = base64.b64encode(f[4]).decode()
                facts[fact_id] = json.loads(decrypt(blob, key))["text"]
    return facts


@pytest.mark.parametrize("between", ["same process", "restart", "second process"])
@pytest.mark.parametrize("lag", [0, 30, 60, 120])
def test_going_back_while_the_removal_is_unknown_never_empties_the_vault(
    stack, monkeypatch, tmp_path, lag, between
):
    """A is corrected to B, the removal of A has an unknown result, and the user
    goes back to A before the subgraph shows it. Whatever the timing, one of
    the two stays."""
    empty = []
    for wait in (1, 15, 30, 45, 60, 75, 90, 110, 130, 150, 180, 300):
        for delay in (30, 60, 90):
            monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path / f"{wait}-{delay}"))
            userop._reset_write_state_for_tests()
            w = World()
            VirtualClock(monkeypatch, w)
            _deploy(w)
            def new_client(w=w):
                client = TotalReclaw(mnemonic=TEST_MNEMONIC, wallet_address=SA)
                client._ensure_address = AsyncMock()
                client._ensure_registered = AsyncMock()
                client._ensure_chain_id = AsyncMock(return_value=100)
                client._chain_id_resolved, client._chain_id = True, 100
                client._relay._relay_url = "http://relay.test"
                key = client._keys.encryption_key
                def active(w=w, key=key):
                    return _vault(w, key, lag)
                async def recall(*a, active=active, **k):
                    return [RerankerResult(id=i, text=t, cosine_sim=0.9) for i, t in active().items()]
                async def state_of(fact_id, active=active):
                    return {"active": fact_id in active(), "pinned": False}
                async def confirmed(fact_id, relay, *, owner, expect="active", w=w, active=active, **k):
                    for _ in range(8):
                        if (fact_id in active()) is (expect == "active"):
                            return True
                        w.advance(4)
                    return False
                client.recall = recall
                client.fetch_recent_facts = AsyncMock(return_value=[])
                client.get_fact_pin_status = AsyncMock(return_value=False)
                client.get_fact_state = state_of
                monkeypatch.setattr("totalreclaw.confirm_indexed.confirm_indexed", confirmed)
                return client, active

            client, active = new_client()
            state = MagicMock()
            state.get_client.return_value = client
            state.is_configured.return_value = True
            state.manual_remember_is_dup_of_pending.return_value = False

            def call(text, replaces=None):
                args = {"text": text, **({"replaces": replaces} if replaces else {})}
                return json.loads(run_sync(tools.remember(args, state)))

            old = call(OLD_LINE)["fact_id"]
            w.advance(200)

            def removal(world, op, delay=delay):
                # The removal was accepted; its answer and its status are lost.
                world.mine_delay = delay
                world.status_lies = {"*": 10**6}
                world.send_faults = ["timeout_reject"] * 9
                world.replica_lag_reads = 0

            def second_send(world, removal=removal):
                world.send_faults = ["timeout_accept"]
                world.after_accept = [removal]

            w.before_send = [lambda world: None, second_send]
            new = call(NEW_LINE, replaces=old)["fact_id"]
            w.send_faults, w.status_lies = [], {}
            if between != "same process":  # a new client knows nothing
                if between == "restart":
                    userop._reset_write_state_for_tests()
                client, active = new_client()
                state.get_client.return_value = client
            w.advance(wait)
            call(OLD_LINE, replaces=new)
            w.mine_delay = 6
            for _ in range(4):
                w.advance(300)
                try:
                    run_sync(client.settle_pending_writes())
                except Exception:  # noqa: BLE001 - only the end state matters
                    pass
            if not active():
                empty.append((wait, delay))
    assert empty == []


# -- a replacement never reuses a stored match ---------------------------------


def _sent_ids(w: World) -> set[str]:
    return {_fields(p)[1].decode() for op in w.ops.values() for p in op.payloads}


@pytest.mark.asyncio
async def test_a_replacement_stores_a_fresh_copy_of_a_stored_match(stack):
    """The match may have its own removal on the way (#887)."""
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    out = json.loads(await tools.remember({"text": OLD_LINE, "replaces": OTHER_ID}, state))
    assert out["stored"] is True and out["fact_id"] != OLD_ID
    assert _sent_ids(w) == {out["fact_id"]}
    assert client.forget.await_args.args == (OTHER_ID,)


@pytest.mark.parametrize("fate", sorted(NOT_LANDED) + ["removal fails"])
def test_ten_repeats_of_an_edit_write_one_copy(stack, fate):
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    if fate == "removal fails":
        client.forget = AsyncMock(return_value={"success": False, "fact_id": OLD_ID})
    else:
        _configure(w, {"mine_delay": 100_000})
    for _ in range(10):
        _mirror_replace(state)
    assert len(_sent_ids(w)) == 1


@pytest.mark.asyncio
async def test_ten_repeats_of_an_unconfirmed_replaces_write_one_copy(stack):
    w, client, state = stack
    w.mine_delay = 100_000
    for _ in range(10):
        out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
        assert out.get("stored") is not True
    assert len(_sent_ids(w)) == 1
    client.forget.assert_not_awaited()


def test_the_copy_is_not_reused_once_its_removal_is_sent_or_it_is_lost(stack):
    _, client, _ = stack
    ledger = ledger_for(client)
    ledger.note_copy([OLD_ID], NEW_LINE, "copy")
    assert ledger.copy_for([OLD_ID], NEW_LINE) == "copy"
    ledger.drop_copy("copy")  # client.forget, before it sends
    assert ledger.copy_for([OLD_ID], NEW_LINE) is None
    ledger.note_copy([OLD_ID], NEW_LINE, "copy")
    ledger.forget(OLD_ID)  # the replacement is complete: reads may still lag
    assert ledger.copy_for([OLD_ID], NEW_LINE) == "copy"
    ledger.forget("copy")  # proven lost, or removed
    assert ledger.copy_for([OLD_ID], NEW_LINE) is None
    ledger.note_copy([OLD_ID], NEW_LINE, "copy")
    ledger.rename("copy", "pinned-copy")  # a pin rewrote it
    assert ledger.copy_for([OLD_ID], NEW_LINE) is None


@pytest.mark.asyncio
async def test_forget_drops_the_copy_even_when_it_is_not_confirmed(stack, monkeypatch):
    w, client, _ = stack
    del client.forget  # the real one
    ledger_for(client).note_copy([OTHER_ID], NEW_LINE, OLD_ID)
    lock = await userop._get_sender_lock(SA)
    async with lock:
        assert not await client.forget(OLD_ID, deadline_s=0)
    assert ledger_for(client).copy_for([OTHER_ID], NEW_LINE) is None


@pytest.mark.asyncio
async def test_a_repeat_after_the_replacement_completed_writes_no_second_copy(stack):
    """Reads lag, so the old fact still shows when the call is repeated."""
    w, client, state = stack

    async def _removed(fact_id, **kwargs):
        ledger_for(client).forget(fact_id)
        return {"success": True, "fact_id": fact_id}

    client.forget = AsyncMock(side_effect=_removed)
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    first = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    again = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    assert first["stored"] is True and again["fact_id"] == first["fact_id"]
    assert len(_sent_ids(w)) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("method, inner, args", [
    ("pin_fact", "pin_fact", ()),
    ("unpin_fact", "unpin_fact", ()),
    ("retype", "execute_retype", ("preference",)),
    ("set_scope", "execute_set_scope", ("work",)),
])
async def test_a_rewrite_drops_the_copy_before_it_sends(stack, monkeypatch, method, inner, args):
    _, client, _ = stack
    ledger_for(client).note_copy([OTHER_ID], NEW_LINE, OLD_ID)
    seen: list = []

    async def _lost(**kwargs):
        seen.append(ledger_for(client).copy_for([OTHER_ID], NEW_LINE))
        raise RuntimeError("answer lost")

    monkeypatch.setattr(f"totalreclaw.client.{inner}", _lost)
    with pytest.raises(RuntimeError):
        await getattr(client, method)(OLD_ID, *args)
    assert seen == [None]


# -- a note does not outlive its copy ------------------------------------------


def test_a_note_lasts_as_long_as_a_recent_write():
    now = [0.0]
    ledger = RecentWriteLedger(ttl_seconds=100, clock=lambda: now[0])
    ledger.note_copy([OLD_ID], NEW_LINE, "copy")
    now[0] = 99
    assert ledger.copy_for([OLD_ID], NEW_LINE) == "copy"
    now[0] = 101
    assert ledger.copy_for([OLD_ID], NEW_LINE) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("pending", [False, True])
async def test_a_copy_removed_elsewhere_is_written_again(stack, monkeypatch, pending):
    w, client, state = stack
    ledger_for(client).note_copy([OLD_ID], NEW_LINE, "gone-id")
    client.fact_removed = AsyncMock(return_value=True)
    if pending:
        record = MagicMock(fact_ids=["gone-id"])
        monkeypatch.setattr(userop, "pending_records", lambda sender: [record])
    client.get_fact_state = AsyncMock(
        side_effect=lambda fid: {"active": fid == OLD_ID, "pinned": False}
    )
    out = json.loads(await tools.remember({"text": NEW_LINE, "replaces": OLD_ID}, state))
    if pending:
        assert out["unconfirmed"] is True and out["fact_id"] == "gone-id"
        assert w.send_count == 0
    else:
        assert out["stored"] is True and out["fact_id"] != "gone-id"


@pytest.mark.asyncio
async def test_a_refused_removal_is_retried_with_the_same_copy(stack):
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    client.forget = AsyncMock(side_effect=[
        {"success": False, "fact_id": OLD_ID}, {"success": True, "fact_id": OLD_ID},
    ])
    args = {"text": NEW_LINE, "replaces": OLD_ID}
    first = json.loads(await tools.remember(args, state))
    assert first["replaced"] is False
    assert "same text and the same replaces" in first["replace_error"]
    assert "totalreclaw_forget" not in first["replace_error"]
    again = json.loads(await tools.remember(args, state))
    assert again["replaced_fact_id"] == OLD_ID and again["fact_id"] == first["fact_id"]
    assert len(_sent_ids(w)) == 1


@pytest.mark.parametrize("route", ["live", "file pass"])
def test_going_back_after_a_failed_removal_stores_the_old_text_again(stack, route):
    """The removal reported a failure and may still land (#887)."""
    w, client, state = stack
    client.get_fact_state = AsyncMock(return_value={"active": True, "pinned": False})
    client.find_duplicate_texts = AsyncMock(side_effect=lambda texts: [True for _ in texts])
    client.forget = AsyncMock(return_value={"success": False, "fact_id": OLD_ID})
    user = Path(mr._hermes_home()) / "memories" / "USER.md"
    user.write_text(OLD_LINE, encoding="utf-8")
    mr.reconcile(state, force=True)
    user.write_text(NEW_LINE, encoding="utf-8")
    if route == "live":
        _mirror_replace(state)
    else:
        mr.reconcile(state, force=True)
    assert client.forget.await_count == 1 and len(_sent_ids(w)) == 1
    client.recall = AsyncMock(return_value=[])
    user.write_text(OLD_LINE, encoding="utf-8")
    if route == "live":
        provider = mp.TotalReclawMemoryProvider(state)
        provider.on_memory_write("replace", "user", OLD_LINE, metadata={"previous_content": NEW_LINE})
        assert mp._MIRROR_WORKER.drain(timeout=30.0)
    else:
        mr.reconcile(state, force=True)
    assert len(_sent_ids(w)) == 2, "the old text is written again"



def test_the_notes_of_copies_have_a_size_limit():
    from totalreclaw.write_gate import RecentWriteLedger

    ledger = RecentWriteLedger(max_entries=2)
    for n in range(3):
        ledger.note_copy([f"old-{n}"], "text", f"new-{n}")
    assert [ledger.copy_for([f"old-{n}"], "text") for n in range(3)] == [None, "new-1", "new-2"]
