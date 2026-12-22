"""``RelayClient`` never hands a loop another loop's HTTP client.

The cache is keyed by ``id(loop)``. A short-lived loop can end and a new one
can get the same address, and with it the same id.
"""
from __future__ import annotations

import asyncio

import pytest

from totalreclaw.relay import RelayClient


def _client_on(rc: RelayClient, loop: asyncio.AbstractEventLoop):
    return loop.run_until_complete(rc._get_http())


@pytest.mark.parametrize("close_first", [True, False])
def test_a_new_loop_with_a_reused_id_gets_its_own_client(close_first):
    rc = RelayClient(relay_url="http://relay.test")
    old, new = asyncio.new_event_loop(), asyncio.new_event_loop()
    try:
        first = _client_on(rc, old)
        if close_first:
            old.close()
        # What a reused address looks like: the old entry sits under the new id.
        rc._http_per_loop[id(new)] = rc._http_per_loop.pop(id(old))
        second = _client_on(rc, new)
        assert second is not first
        assert _client_on(rc, new) is second, "and keeps it"
    finally:
        old.close()
        new.close()
