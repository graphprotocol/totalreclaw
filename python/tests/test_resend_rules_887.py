"""When a lost write is sent again, and when its facts are released instead.

``on_lost`` releases the facts from the write ledger so they can be stored
again. A write that is sent again must not be released, and one that is not
must be.
"""
from __future__ import annotations

import asyncio
import json
from unittest.mock import MagicMock

import pytest

import totalreclaw.userop as userop
from totalreclaw.hermes import memory_provider as mp
from tests.test_replace_keeps_old_887_886 import _forget_answers, stack  # noqa: F401
from tests.test_userop_write_path_646_650 import AUTH, KEY, S, deploy, make, one


def _record(lost: list, **kw) -> userop._PendingRecord:
    fields = dict(
        hashes=["0x" + "11" * 32], nonce=5, sent_block=0, carried_factory=False,
        fact_ids=["a"], accepted_at=userop._now(), on_lost=lost.append,
        payloads=[b"p"], resend_ok=True, resends=0,
    )
    fields.update(kw)
    return userop._PendingRecord(**fields)


@pytest.mark.parametrize(
    "record, proven, can_send, sent_again",
    [
        ({}, True, True, True),
        ({"resends": 1}, True, True, False),      # once only
        ({}, False, True, False),                 # only with proof
        ({"resend_ok": False}, True, True, False),
        ({}, True, False, False),                 # nobody can sign
        ({"accepted_at": userop._now() - userop.STALE_MAX_AGE_S - 1}, True, True, False),  # too old
    ],
    ids=["proven", "second-time", "no-proof", "not-resendable", "no-key", "too-old"],
)
def test_a_lost_write_is_queued_to_send_or_released(record, proven, can_send, sent_again):
    lost: list = []
    sink: list = []
    rec = _record(lost, **record)
    asyncio.run(userop._resend_or_release(rec, sink if can_send else None, proven))
    assert sink == ([rec] if sent_again else [])
    assert lost == ([] if sent_again else [["a"]])


def _resend(monkeypatch, error: BaseException) -> list:
    lost: list = []

    async def _fails(kw):
        raise error

    monkeypatch.setattr(userop, "_once_with_refresh", _fails)
    records = [_record(lost), _record(lost, fact_ids=["b"])]
    try:
        asyncio.run(userop._resend_lost(records, {"sender": S}))
    except asyncio.CancelledError:
        lost.append("cancelled")
    return lost


def test_an_unconfirmed_resend_is_not_released(monkeypatch):
    error = userop.UserOpAmbiguousError(
        "x", fact_ids=["a"], hashes=["0x1"], nonce=5, sent_block=0
    )
    assert _resend(monkeypatch, error) == []


def test_a_failed_resend_is_released(monkeypatch):
    assert _resend(monkeypatch, userop.WriteDeadlineError("x")) == [["a"], ["b"]]


@pytest.mark.parametrize("error", [asyncio.CancelledError(), RuntimeError("shutdown")])
def test_a_resend_that_was_parked_is_not_released(monkeypatch, error):
    """A send cut short stays tracked and may still be mined."""
    userop._reset_write_state_for_tests()
    lost: list = []

    async def _parks_then_stops(kw):
        userop._park(
            S, [userop._Attempt("0x" + "33" * 32, 6, 0, False)], list(kw["fact_ids"]),
            kw["on_lost"], resends=kw["resends"],
        )
        raise error

    monkeypatch.setattr(userop, "_once_with_refresh", _parks_then_stops)
    base = {"sender": S, "data_edge_address": None}
    try:
        asyncio.run(userop._resend_lost([_record(lost)], base))
    except asyncio.CancelledError:
        pass
    userop._reset_write_state_for_tests()
    assert lost == []


def test_a_cancelled_resend_releases_it_and_the_rest(monkeypatch):
    assert _resend(monkeypatch, asyncio.CancelledError()) == [["a"], ["b"], "cancelled"]


@pytest.mark.asyncio
async def test_settle_that_fails_releases_what_it_had_queued(monkeypatch):
    w = make(monkeypatch, bundle_delay=1000)
    deploy(w)
    lost: list = []
    await one(b"s-a", fact_ids=["a"])

    async def _queues_then_fails(http, ctx, deadline, sink=None):
        sink.append(_record(lost))
        raise RuntimeError("chain unreadable")

    monkeypatch.setattr(userop, "_settle_pending", _queues_then_fails)
    with pytest.raises(RuntimeError):
        await userop.settle_pending_writes(
            sender=S, relay_url="http://relay.test", auth_key_hex=AUTH, wallet_address=S,
            chain_id=100, eoa_address="0x" + "22" * 20, eoa_private_key=KEY,
        )
    assert lost == [["a"]]


@pytest.mark.parametrize("error", [asyncio.CancelledError(), KeyboardInterrupt()])
def test_a_cancelled_submit_releases_what_it_had_queued(monkeypatch, error):
    lost: list = []

    async def _queues_then_stops(kw):
        kw["lost_sink"].append(_record(lost))
        raise error

    monkeypatch.setattr(userop, "_once_with_refresh", _queues_then_stops)
    kw = dict.fromkeys((
        "sender", "eoa_address", "eoa_private_key", "relay_url", "auth_key_hex",
        "wallet_address", "chain_id", "client_id", "session_id", "data_edge_address",
        "profile",
    ))
    with pytest.raises(type(error)):
        asyncio.run(userop._submit_userop(**kw))
    assert lost == [["a"]]


@pytest.mark.asyncio
@pytest.mark.parametrize("confirm, again", [("accept", True), ("receipt", True), ("executed", False)])
async def test_only_a_write_reported_as_done_or_pending_is_sent_again(monkeypatch, confirm, again):
    """An ``executed`` caller was told "unconfirmed" and repeats it itself."""
    w = make(monkeypatch, bundle_delay=1000)
    deploy(w)
    try:
        await one(b"c-a", fact_ids=["a"], confirm=confirm)
    except userop.UserOpAmbiguousError:
        pass
    assert [r.resend_ok for r in userop.pending_records(S)] == [again]


def test_the_not_found_count_is_bounded(stack, monkeypatch):  # noqa: F811
    _, client, _ = stack
    for i in range(mp._NOT_FOUND_MAX + 5):
        mp._count_not_found(client, f"id-{i}")
    counts = mp._NOT_FOUND[client]
    assert len(counts) == mp._NOT_FOUND_MAX
    assert "id-0" not in counts and f"id-{mp._NOT_FOUND_MAX + 4}" in counts


def test_a_pinned_answer_drops_the_not_found_count(stack, monkeypatch):  # noqa: F811
    _, client, state = stack
    gone = {"not_found": True, "deleted": False, "error": "not found"}
    _forget_answers(monkeypatch, {"a": [gone, {"kept_pinned": True}]})
    mp._mirror_forget(state, ["a"])
    mp._mirror_forget(state, ["a"])
    assert "a" not in mp._NOT_FOUND.get(client, {})


# -- the answers of an unconfirmed correction ---------------------------------


@pytest.mark.asyncio
async def test_unconfirmed_correction_says_it_may_not_have_been_saved(stack):  # noqa: F811
    from totalreclaw.hermes import tools

    w, _, state = stack
    w.mine_delay = 100_000
    args = {"text": "User lives in Porto and works at Acme.",
            "replaces": "22222222-2222-4222-8222-222222222222"}
    first = json.loads(await tools.remember(args, state))
    w.status_lies = {"*": 1000}
    w.advance(3600)
    again = json.loads(await tools.remember(args, state))
    for out in (first, again):
        assert out["unconfirmed"] is True
        assert "may not have been saved" in out["reason"], out
