"""A tag with many rows shares a query with a rare tag and fills the page. The
rare tag's memory must still be found when the candidate pool stops the walk
through that chunk."""
from __future__ import annotations

import asyncio
import contextlib

import pytest

import totalreclaw.operations as operations
from totalreclaw.unreachable import watch_search

OWNER = "0x" + "ab" * 20
PAGE = 20
TAGS = ["common", "m2", "m3", "aaa-rare", "m5"]
# Newest-first is by row id, which starts with the tag: the rare row is last.
ROWS = [(f"common:{i:03d}", "common", f"f{i}") for i in range(100)] + [(f"m2:{i}", "m2", f"g{i}") for i in range(10)] + [("aaa-rare:x", "aaa-rare", "rare")]


class Relay:
    def __init__(self, fail_parts: bool = False):
        self.asked: list = []  # the tag list of each index sub-query
        self.fetched: list = []
        self.fail_parts = fail_parts

    def _page(self, tags, first, last_id=None):
        self.asked.append(tags)
        hit = [r for r in ROWS if r[1] in tags and (last_id is None or r[0] > last_id)]
        hit.sort(reverse=last_id is None)
        return [{"id": i, "fact": {"id": f}} for i, _, f in hit[:first]]

    async def query_subgraph(self, gql, v, chain=None):
        if "ids" in v:
            self.fetched += v["ids"]
            return {"data": {"facts": []}}
        if "trapdoors" in v:
            if self.fail_parts and len(v["trapdoors"]) == 1:
                raise RuntimeError("down")
            return {"data": {"blindIndexes": self._page(v["trapdoors"], v["first"], v.get("lastId"))}}
        if "t0" in v:
            if self.fail_parts and len(v["t0"]) == 1:
                raise RuntimeError("down")
            n = sum(1 for k in v if k[0] == "t" and k[1:].isdigit())
            return {"data": {f"c{i}": self._page(v[f"t{i}"], v["first"]) for i in range(n)}}
        return {"data": {"facts": []}}


@pytest.fixture(autouse=True)
def _small(monkeypatch):
    monkeypatch.setattr(operations, "DEFAULT_PAGE_SIZE", PAGE)


def _search(monkeypatch, tags, pool, **kw):
    monkeypatch.setattr(operations.blind_tags, "query_trapdoors", lambda *a, **k: list(tags))
    relay = Relay(**kw)
    asyncio.run(operations.search_facts("q", None, OWNER, relay, max_candidates=pool))
    return relay


def _singles(relay):
    return sorted(t[0] for t in relay.asked if len(t) == 1)


def test_full_chunk_stopped_by_the_pool_is_read_one_tag_at_a_time(monkeypatch):
    relay = _search(monkeypatch, TAGS, 10)
    assert "rare" in relay.fetched
    assert _singles(relay) == sorted(TAGS)
    # The tag whose own page is full adds nothing: no more payloads to load.
    assert len(relay.fetched) == PAGE + 1


def test_no_extra_query_when_the_walk_reads_the_whole_chunk(monkeypatch):
    relay = _search(monkeypatch, TAGS, 1000)
    assert "rare" in relay.fetched
    assert _singles(relay) == []


def test_no_extra_query_when_no_page_is_full(monkeypatch):
    relay = _search(monkeypatch, ["aaa-rare", "m3"], 10)
    assert relay.fetched == ["rare"]
    assert relay.asked == [["aaa-rare", "m3"]]


def test_a_failed_part_keeps_the_chunk_page_and_reports_the_loss(monkeypatch):
    # The fake has no payloads, so the search ends with the parts' error.
    with watch_search() as lost, contextlib.suppress(RuntimeError):
        relay = Relay(fail_parts=True)
        monkeypatch.setattr(operations.blind_tags, "query_trapdoors", lambda *a, **k: list(TAGS))
        asyncio.run(operations.search_facts("q", None, OWNER, relay, max_candidates=10))
    assert len(relay.fetched) == PAGE
    assert lost
