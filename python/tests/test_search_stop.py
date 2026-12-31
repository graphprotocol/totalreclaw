"""More than 6 groups of chunks. One answers with a full page, one is refused or
silent: what is waiting is not sent, and a refused search is an error, also
when its rows are already in the shared map. An answer to an older request does
not end a later pause."""
from __future__ import annotations

import asyncio

import httpx
import pytest

import totalreclaw.operations as operations
from totalreclaw.relay import RelayClient, RelayReadError, reset_refusals, route_refused

OWNER = "0x" + "ab" * 20
TAGS = [f"t{i}" for i in range(300)]  # 60 chunks, 10 groups
HITS = [{"id": f"r{i}-t0", "fact": {"id": f"r{i}"}} for i in range(3)]


def _refusal(status: int) -> RelayReadError:
    request = httpx.Request("POST", "https://relay.test/v1/subgraph")
    return RelayReadError(httpx.Response(status, request=request))


class Relay:
    def __init__(self):
        self.failure: Exception | None = None
        self.groups = 0
        self.pages = 0
        self.loads = 0

    async def query_subgraph(self, gql, v, chain=None):
        if "ids" in v:
            self.loads += 1
            return {"data": {"facts": [{"id": i, "encryptedBlob": "00", "isActive": True} for i in v["ids"]]}}
        if "lastId" in v or ("trapdoors" in v and self.groups):
            self.pages += 1
            return {"data": {"blindIndexes": []}}
        if "t0" not in v:
            return {"data": {"facts": []}}
        self.groups += 1
        nth = self.groups
        await asyncio.sleep(0.005 if nth == 2 else 0.02)
        if nth == 2 and self.failure is not None:
            raise self.failure
        return {"data": {f"c{i}": HITS if nth == 1 and i == 0 else [] for i in range(6)}}


@pytest.fixture(autouse=True)
def _small(monkeypatch):
    monkeypatch.setattr(operations, "DEFAULT_PAGE_SIZE", 3)
    monkeypatch.setattr(operations.blind_tags, "query_trapdoors", lambda *a, **k: list(TAGS))


def _search(relay):
    return operations.search_facts("q", None, OWNER, relay)


def test_no_index_read_after_no_answer_in_time_and_the_rows_are_loaded():
    relay = Relay()
    relay.failure = httpx.ReadTimeout("slow")
    try:
        asyncio.run(_search(relay))
    except Exception:  # the made-up rows do not decrypt
        pass
    assert relay.groups < 10
    assert relay.pages == 0
    assert relay.loads == 1


@pytest.mark.parametrize("status", [401, 403, 426, 429])
def test_nothing_more_is_sent_after_a_refusal(status):
    relay = Relay()
    relay.failure = _refusal(status)
    with pytest.raises(RelayReadError):
        asyncio.run(_search(relay))
    assert relay.groups < 10
    assert (relay.pages, relay.loads) == (0, 0)


@pytest.mark.parametrize("status", [401, 403, 429])
def test_a_refusal_is_an_error_also_with_the_rows_in_the_shared_map(status):
    relay = Relay()

    async def twice():
        with operations.sharing_payloads():
            await _search(relay)
            relay.groups, relay.failure = 0, _refusal(status)
            await _search(relay)

    with pytest.raises(RelayReadError):
        asyncio.run(twice())
    assert relay.loads == 1


@pytest.mark.parametrize("status,code", [(429, "rate_limited"), (426, "client_unsupported")])
def test_an_older_good_answer_does_not_end_a_later_refusal(status, code):
    reset_refusals()
    sent: list = []

    async def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        if len(sent) == 1:
            await asyncio.sleep(0.05)
            return httpx.Response(200, json={"data": {}})
        return httpx.Response(status, json={"error_code": code})

    async def run():
        relay = RelayClient(relay_url="https://relay.test", auth_key_hex="00" * 32)
        relay._http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        first = asyncio.ensure_future(relay.query_subgraph("q", {}))
        await asyncio.sleep(0.01)
        with pytest.raises(RelayReadError):
            await relay.query_subgraph("q", {})
        await first
        return relay

    relay = asyncio.run(run())
    if status == 426:
        assert route_refused("https://relay.test", "subgraph")
    else:
        assert relay.read_block() is not None
    reset_refusals()
