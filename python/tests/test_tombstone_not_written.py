"""A tombstone that was not written leaves a trace and is not counted as done.

``forget_fact`` does not raise: it returns ``success=False``. The account may
just be busy with another write.
"""
from __future__ import annotations

import logging

import pytest

import totalreclaw.userop as userop
from totalreclaw.agent import lifecycle
from totalreclaw.operations import ForgetResult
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
