"""A final failure of one grouped request (a refusal, or no answer in time)
is not asked again in smaller requests."""
from __future__ import annotations

import asyncio

import httpx
import pytest

import totalreclaw.operations as operations
from totalreclaw.relay import RelayReadError
from totalreclaw.relay_login import SignInFailed

OWNER = "0x" + "ab" * 20
TAGS = [f"t{i}" for i in range(60)]  # 12 chunks, 2 groups


def _refusal(status: int) -> RelayReadError:
    request = httpx.Request("POST", "https://relay.test/v1/subgraph")
    return RelayReadError(httpx.Response(status, request=request))


class Relay:
    def __init__(self, failure: Exception):
        self.failure = failure
        self.sent: list = []

    async def query_subgraph(self, gql, v, chain=None):
        kind = "group" if "t0" in v else "single" if "trapdoors" in v else "load" if "ids" in v else "broad"
        self.sent.append(kind)
        if kind == "group":
            raise self.failure
        return {"data": {"facts": [], "blindIndexes": []}}


def _search(monkeypatch, failure):
    monkeypatch.setattr(operations.blind_tags, "query_trapdoors", lambda *a, **k: list(TAGS))
    relay = Relay(failure)
    try:
        asyncio.run(operations.search_facts("q", None, OWNER, relay))
    except type(failure):
        pass
    return relay


@pytest.mark.parametrize("status", [401, 403, 426, 429])
def test_nothing_more_is_sent_after_a_refusal(monkeypatch, status):
    assert _search(monkeypatch, _refusal(status)).sent == ["group"]


def test_nothing_more_is_sent_when_the_sign_in_stands_in_the_way(monkeypatch):
    request = httpx.Request("POST", "https://relay.test/v1/auth/login")
    failure = SignInFailed(httpx.Response(503, request=request), "unusable_answer", "https://relay.test")
    assert _search(monkeypatch, failure).sent == ["group"]


def test_no_index_read_after_no_answer_in_time(monkeypatch):
    sent = _search(monkeypatch, httpx.ReadTimeout("slow")).sent
    assert sent == ["group", "broad"]
