"""``RelayClient`` never hands a loop another loop's HTTP client.

A short-lived loop can end and a new one can get the same address, and with it
the same ``id``, so the cache is keyed by the loop itself.
"""
from __future__ import annotations

import asyncio
import gc
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest

from totalreclaw.agent.loop_runner import run_sync
from totalreclaw.relay import RelayClient


def relay() -> RelayClient:
    return RelayClient(relay_url="http://relay.test")


def test_each_loop_keeps_its_own_client_and_ended_loops_are_dropped():
    rc = relay()

    async def twice():
        first = await rc._get_http()
        assert await rc._get_http() is first
        await first.aclose()
        return first

    seen = [asyncio.run(twice()) for _ in range(20)]
    assert len(set(map(id, seen))) == 20
    gc.collect()
    assert len(rc._http_per_loop) <= 1


def test_a_closed_loop_that_is_still_referenced_is_dropped():
    rc = relay()
    old, new = asyncio.new_event_loop(), asyncio.new_event_loop()
    try:
        old.run_until_complete(rc._get_http())
        old.close()
        new.run_until_complete(rc._get_http())
        assert list(rc._http_per_loop) == [new]
        new.run_until_complete(rc.close())
    finally:
        old.close()
        new.close()


def test_close_closes_only_the_client_of_its_own_loop():
    rc = relay()
    mine, other = asyncio.new_event_loop(), asyncio.new_event_loop()
    try:
        theirs = other.run_until_complete(rc._get_http())
        own = mine.run_until_complete(rc._get_http())
        mine.run_until_complete(rc.close())
        assert own.is_closed and not theirs.is_closed
        assert other.run_until_complete(rc._get_http()) is theirs
        other.run_until_complete(rc.close())
        assert theirs.is_closed
    finally:
        mine.close()
        other.close()


def test_a_client_made_while_close_runs_is_kept():
    rc = relay()

    async def run():
        old = await rc._get_http()
        closing = asyncio.ensure_future(rc.close())
        await asyncio.sleep(0)
        new = await rc._get_http()
        await closing
        assert new is not old and not new.is_closed
        assert await rc._get_http() is new
        await rc.close()

    class Slow(httpx.AsyncClient):
        async def aclose(self):
            await asyncio.sleep(0.01)
            await super().aclose()

    async def with_slow_client():
        rc._http = Slow()
        await run()

    asyncio.run(with_slow_client())


def test_a_client_set_outside_a_loop_is_used_by_every_loop():
    rc = relay()

    async def other():
        return await rc._get_http()

    before = asyncio.new_event_loop()
    try:
        before.run_until_complete(other())  # a loop with a client of its own
        mock = httpx.AsyncClient()
        rc._http = mock
        assert rc._http is mock
        assert before.run_until_complete(other()) is mock
        assert asyncio.run(other()) is mock
        before.run_until_complete(rc.close())
        assert mock.is_closed and rc._http is None
    finally:
        before.close()


@pytest.fixture
def server():
    """A local keep-alive server. ``url`` and the number of connections made."""
    connections = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            connections.append(1)

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")

        def log_message(self, *args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}", connections
    httpd.shutdown()
    httpd.server_close()


async def get(rc: RelayClient, url: str) -> None:
    assert (await (await rc._get_http()).get(url)).status_code == 200


def test_threads_whose_loop_is_never_closed_leave_nothing_behind(server):
    url, _ = server
    rc = relay()

    def call():
        asyncio.new_event_loop().run_until_complete(get(rc, url))

    for _ in range(20):
        thread = threading.Thread(target=call)
        thread.start()
        thread.join()
    gc.collect()
    assert len(rc._http_per_loop) <= 1


def test_our_own_loop_reuses_its_connection(server):
    url, connections = server
    rc = relay()
    run_sync(get(rc, url))
    run_sync(get(rc, url))
    assert len(connections) == 1
    run_sync(rc.close())
