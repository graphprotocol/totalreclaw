"""A tombstone that was not written leaves a trace and is not counted as done.

``forget_fact`` does not raise: it returns ``success=False``. The account may
just be busy with another write.
"""
from __future__ import annotations

import logging

import httpx
import pytest

import totalreclaw.userop as userop
from totalreclaw.agent import lifecycle
from totalreclaw.operations import ForgetResult
from totalreclaw.write_gate import ledger_for
from tests.test_callers_maybe_stored_646_650 import SA, stack  # noqa: F401

OLD_ID = "11111111-1111-4111-8111-111111111111"


@pytest.mark.asyncio
async def test_a_busy_account_is_logged_with_the_error_class_and_the_id(stack, caplog):  # noqa: F811
    w, client, _ = stack
    lock = await userop._get_sender_lock(SA)
    async with lock:
        with caplog.at_level(logging.WARNING, logger="totalreclaw.operations"):
            result = await client.forget(OLD_ID, deadline_s=0)
    assert not result and w.send_count == 0
    lines = [r.getMessage() for r in caplog.records if r.name == "totalreclaw.operations"]
    assert len(lines) == 1
    assert "AccountBusyError" in lines[0] and OLD_ID in lines[0]


def test_a_queued_update_whose_tombstone_failed_is_not_done(stack):  # noqa: F811
    _, client, _ = stack

    async def _not_pinned(fact_id):
        return False

    async def _not_written(fact_id):
        return ForgetResult(success=False, fact_id=fact_id)

    client.get_fact_pin_status = _not_pinned
    client.forget = _not_written
    assert lifecycle._tombstone_replaced_fact(client, OLD_ID, "new-id") is False


# -- the "removal unsure" mark is cleared only when nothing can have been sent --


def _refuse(monkeypatch, method, error):
    """The relay refuses ``method``; every other call reaches the fake world."""
    real = userop._relay_rpc

    async def _rpc(http, relay_url, headers, name, params, **kwargs):
        if name == method:
            raise error
        return await real(http, relay_url, headers, name, params, **kwargs)

    monkeypatch.setattr(userop, "_relay_rpc", _rpc)


def _http_429():
    request = httpx.Request("POST", "http://relay.test/v1/bundler")
    return httpx.HTTPStatusError(
        "429", request=request, response=httpx.Response(429, request=request)
    )


@pytest.mark.asyncio
async def test_a_removal_refused_before_it_was_sent_is_not_unsure(stack, monkeypatch):  # noqa: F811
    w, client, _ = stack
    _refuse(monkeypatch, "pm_sponsorUserOperation", _http_429())
    assert not await client.forget(OLD_ID)
    assert w.send_count == 0
    assert not ledger_for(client).removal_unsure(OLD_ID)


@pytest.mark.asyncio
async def test_a_busy_account_leaves_no_unsure_mark(stack):  # noqa: F811
    _, client, _ = stack
    lock = await userop._get_sender_lock(SA)
    async with lock:
        assert not await client.forget(OLD_ID, deadline_s=0)
    assert not ledger_for(client).removal_unsure(OLD_ID)


@pytest.mark.asyncio
async def test_a_removal_whose_send_got_no_answer_stays_unsure(stack):  # noqa: F811
    w, client, _ = stack
    w.send_faults = ["http429"] * 20
    assert not await client.forget(OLD_ID)
    assert ledger_for(client).removal_unsure(OLD_ID)


@pytest.mark.asyncio
async def test_a_refused_retry_does_not_clear_an_earlier_unsure_mark(stack):  # noqa: F811
    _, client, _ = stack
    ledger_for(client).mark_removal_unsure(OLD_ID)
    lock = await userop._get_sender_lock(SA)
    async with lock:
        assert not await client.forget(OLD_ID, deadline_s=0)
    assert ledger_for(client).removal_unsure(OLD_ID)


def test_a_refused_removal_does_not_clear_a_mark_set_after_its_own(stack):  # noqa: F811
    _, client, _ = stack
    ledger = ledger_for(client)
    first = ledger.mark_removal_unsure(OLD_ID)
    ledger.mark_removal_unsure(OLD_ID)  # a second removal of the same fact
    ledger.removal_not_sent(OLD_ID, first)
    assert ledger.removal_unsure(OLD_ID)
