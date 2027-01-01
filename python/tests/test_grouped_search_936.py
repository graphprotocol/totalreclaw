"""Trapdoor chunks go out as aliased sub-queries of a few requests (#936),
with the same candidates, in the same order, as one request per chunk."""
from __future__ import annotations

import asyncio
import gc
import json
import random

import httpx
import pytest

import totalreclaw.operations as operations
from totalreclaw import confirm_indexed as ci, unreachable
from totalreclaw.client import TotalReclaw
from totalreclaw.relay import RelayRateLimited, RelayReadError
from tests.fakes.fake_dataedge import FakeDataEdge
from tests.test_callers_maybe_stored_646_650 import SA, TEST_MNEMONIC

WORDS = (
    "porto lisbon coffee tea climbing running python rust kubernetes graphql invoice "
    "budget garden tomato piano guitar sister brother dentist flight hotel tokyo berlin "
    "allergy peanut meeting deadline roadmap contract lawyer bicycle marathon recipe"
).split()
QUERIES = [
    "Where did my sister move and what coffee does she drink at the hotel in Porto",
    "budget meeting deadline for the kubernetes roadmap contract in Berlin",
    "peanut allergy recipe",
]


def _embedding(text: str) -> list:
    out = [0.0] * 640
    for word in text.lower().split():
        rng = random.Random(word)
        for i in range(640):
            out[i] += rng.gauss(0, 1)
    norm = sum(x * x for x in out) ** 0.5 or 1.0
    return [x / norm for x in out]


@pytest.fixture(scope="module", params=[50, 500])
def vault(request):
    edge = FakeDataEdge("v1")
    mp = pytest.MonkeyPatch()
    mp.setattr(operations, "build_and_send_userop_batch", edge.send_batch)
    client = TotalReclaw(mnemonic=TEST_MNEMONIC, wallet_address=SA)
    client._registered = client._chain_id_resolved = True
    client._chain_id = 100
    rng = random.Random(7)
    texts = [f"note {i} " + " ".join(rng.sample(WORDS, 6)) for i in range(request.param)]

    async def seed():
        client._ensure_address = client._ensure_registered = _nothing
        for start in range(0, len(texts), 15):
            await client.remember_batch(
                [{"text": t, "embedding": _embedding(t)} for t in texts[start : start + 15]]
            )

    asyncio.run(seed())
    mp.undo()
    return edge, client


async def _nothing():
    return None


def _search(vault, query: str, per_request: int, monkeypatch, fail=None, **kw):
    """(ids in order, requests). ``fail(gql, variables)`` may replace an answer."""
    edge, client = vault
    monkeypatch.setattr(operations, "SEARCH_SUBQUERIES_PER_REQUEST", per_request)
    calls: list = []

    async def relay_query(gql, variables, chain=None):
        calls.append((gql, variables))
        if fail is not None:
            answer = await fail(edge, gql, variables)
            if answer is not None:
                return answer
        return await edge.query(gql, variables)

    client._relay.query_subgraph = relay_query
    results = asyncio.run(
        client.recall(query, query_embedding=_embedding(query), top_k=20, max_candidates=100, **kw)
    )
    return [r.id for r in results], calls


def _chunks_of(gql, variables) -> list:
    if "SearchByBlindIndexGroup" in gql:
        return [variables[k] for k in variables if k.startswith("t") and k[1:].isdigit()]
    return [variables["trapdoors"]] if "trapdoors" in variables else []


@pytest.mark.parametrize("query", QUERIES)
def test_same_ids_in_the_same_order_with_fewer_requests(vault, query, monkeypatch):
    one_each, before = _search(vault, query, 1, monkeypatch)
    grouped, after = _search(vault, query, 6, monkeypatch)
    assert grouped == one_each and grouped
    chunks = sum(len(_chunks_of(*c)) for c in before)
    assert sum(len(_chunks_of(*c)) for c in after) == chunks
    assert all(len(_chunks_of(*c)) <= 6 for c in after)
    searches = [c for c in after if _chunks_of(*c)]
    assert len(searches) == -(-chunks // 6)


def test_each_sub_query_is_the_single_query_with_its_own_trapdoors():
    single = operations.SEARCH_QUERY
    body = " ".join(single[single.index("blindIndexes(") : single.rindex("}")].split())
    grouped = " ".join(operations._grouped_search_query(3).split())
    for i in range(3):
        assert f"c{i}: " + body.replace("$trapdoors", f"$t{i}") in grouped


def _failing_chunk(bad: str, how: str):
    """Every request that holds the chunk with trapdoor ``bad`` fails."""

    async def fail(edge, gql, variables):
        if not any(bad in chunk for chunk in _chunks_of(gql, variables)):
            return None
        if how == "timeout":
            raise httpx.ReadTimeout("slow")
        if how == "connection":
            raise httpx.ConnectError("reset")
        if how == "too_large":
            raise _http_error(413, RelayReadError)
        if "SearchByBlindIndexGroup" not in gql:
            return {"errors": [{"message": "indexer"}], "data": None}
        partial = (await edge.query(gql, variables))["data"]
        for key, chunk in variables.items():
            if key.startswith("t") and key[1:].isdigit() and bad in chunk:
                partial[f"c{key[1:]}"] = None
        return {"errors": [{"message": "indexer"}], "data": partial}

    return fail


def _http_error(status: int, cls):
    response = httpx.Response(status, request=httpx.Request("POST", "http://relay.test"))
    return cls(response)


@pytest.mark.parametrize("how", ["errors", "timeout", "too_large", "connection"])
@pytest.mark.parametrize("position", [0, -1])
def test_one_failing_chunk_costs_only_that_chunk(vault, how, position, monkeypatch):
    query = QUERIES[0]
    _, before = _search(vault, query, 1, monkeypatch)
    bad = [c for call in before for c in _chunks_of(*call)][position][0]
    one_each, _ = _search(vault, query, 1, monkeypatch, fail=_failing_chunk(bad, how))
    with unreachable.watch_search() as lost:
        grouped, calls = _search(vault, query, 6, monkeypatch, fail=_failing_chunk(bad, how))
    if how == "timeout":
        # The whole group is lost with its one request, and said so.
        assert grouped
        holding = [c for c in calls if any(bad in chunk for chunk in _chunks_of(*c))]
        assert len(holding) == 1, "no answer in time: not asked again"
        assert lost, "the loss is noted"
        return
    assert grouped == one_each and grouped
    singles = [c for c in calls if "SearchByBlindIndexGroup" not in c[0] and "trapdoors" in c[1]]
    bad_singles = [c for c in singles if bad in c[1]["trapdoors"]]
    assert len(bad_singles) == 1, "asked alone once, not again"


def test_a_rate_limit_does_not_start_the_one_by_one_fallback(vault, monkeypatch):
    seen: list = []

    async def refuse(edge, gql, variables):
        seen.append(gql)
        if "SearchByBlindIndexGroup" in gql:
            raise _http_error(429, RelayRateLimited)
        return None

    with pytest.raises(RelayRateLimited):
        _search(vault, QUERIES[0], 6, monkeypatch, fail=refuse)
    assert len(seen) == 1


def _broken_group(how):
    """Only the grouped request fails; its chunks answer alone."""

    async def fail(edge, gql, variables):
        if "SearchByBlindIndexGroup" not in gql:
            return None
        if how == "not_json":
            raise json.JSONDecodeError("Expecting value", "<html>", 0)
        if how == "group_missing":
            answer = await edge.query(gql, variables)
            del answer["data"]["c1"]
            return answer
        raise _http_error(int(how), RelayReadError)

    return fail


@pytest.mark.parametrize("how", ["503", "520", "not_json", "group_missing"])
def test_after_any_other_failure_the_chunks_are_asked_one_by_one(vault, how, monkeypatch):
    healthy, _ = _search(vault, QUERIES[0], 6, monkeypatch)
    ids, calls = _search(vault, QUERIES[0], 6, monkeypatch, fail=_broken_group(how))
    assert ids == healthy and ids
    first_group = _chunks_of(*calls[0])
    singles = [v["trapdoors"] for _, v in calls if "trapdoors" in v]
    assert singles[: len(first_group)] == first_group


@pytest.mark.parametrize("status", [401, 403])
def test_a_refused_group_is_not_asked_again(vault, status, monkeypatch):
    with pytest.raises(RelayReadError):
        _search(vault, QUERIES[0], 6, monkeypatch, fail=_broken_group(str(status)))


def test_a_cancelled_search_cancels_the_broadened_query(vault, monkeypatch):
    edge, client = vault
    cancelled: list = []

    async def relay_query(gql, variables, chain=None):
        if "SearchByBlindIndexGroup" in gql:
            raise _timeout()
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.append(gql)
            raise

    async def run():
        client._relay.query_subgraph = relay_query
        search = asyncio.ensure_future(client.recall(
            _LONG_QUERY, query_embedding=_embedding(_LONG_QUERY), top_k=20, max_candidates=100))
        await asyncio.sleep(0.5)
        search.cancel()
        with pytest.raises(asyncio.CancelledError):
            await search
        # No wait: the search has seen the task end before it raised.
        assert sum(_is_broadened(g) for g in cancelled) == 1

    asyncio.run(run())


def test_a_forget_does_not_poll_at_time_zero(vault, monkeypatch):
    seen: list = []

    async def confirm(fact_id, relay, **kwargs):
        seen.append(kwargs)
        return True

    async def send(**kwargs):
        return "0xhash"

    monkeypatch.setattr(ci, "confirm_indexed", confirm)
    monkeypatch.setattr(operations, "build_and_send_userop", send)
    _, client = vault
    client._ensure_address = client._ensure_registered = _nothing
    asyncio.run(client.forget("11111111-1111-4111-8111-111111111111"))
    assert [(k["expect"], k.get("unmined")) for k in seen] == [("inactive", True)]


# -- the confirm poll ----------------------------------------------------------


def _poll_times(monkeypatch, *, visible_after: float, unmined: bool, expect="inactive", seen=True,
                failing_polls=0, timeout_ms=None):
    clock = [0.0]
    polls: list = []

    async def sleep(seconds):
        clock[0] += seconds

    monkeypatch.setattr(ci, "_now", lambda: clock[0])
    monkeypatch.setattr(ci, "_sleep", sleep)

    class Relay:
        async def query_subgraph(self, gql, variables, chain=None):
            polls.append(clock[0])
            if len(polls) <= failing_polls:
                raise _timeout()
            if not seen:
                return {"data": {"facts": []}}
            active = clock[0] < visible_after
            return {"data": {"facts": [
                {"id": variables["ids"][0], "owner": SA, "isActive": active, "blockNumber": "1"}
            ]}}

    done = asyncio.run(ci.confirm_indexed(
        "11111111-1111-4111-8111-111111111111", Relay(), owner=SA, expect=expect, unmined=unmined,
        timeout_ms=timeout_ms,
    ))
    return done, polls, clock[0]


@pytest.mark.parametrize("visible_after", [0.5, 1, 2, 6, 12, 25, 99])
def test_an_unmined_write_is_confirmed_at_the_same_time_with_one_poll_less(monkeypatch, visible_after):
    done, polls, at = _poll_times(monkeypatch, visible_after=visible_after, unmined=False)
    new_done, new_polls, new_at = _poll_times(monkeypatch, visible_after=visible_after, unmined=True)
    assert (new_done, new_at) == (done, at)
    assert new_polls == polls[1:]


@pytest.mark.parametrize("unmined, expected", [(False, [0, 1, 3]), (True, [1, 3, 7])])
def test_a_forget_of_a_missing_fact_gives_up_after_three_real_polls(monkeypatch, unmined, expected):
    done, polls, at = _poll_times(monkeypatch, visible_after=99, unmined=unmined, seen=False)
    assert (done, polls, at) == (False, expected, expected[-1])


def test_a_failed_poll_is_not_a_missing_answer(monkeypatch):
    done, polls, _ = _poll_times(
        monkeypatch, visible_after=99, unmined=True, seen=False, failing_polls=2)
    assert (done, polls) == (False, [1, 3, 7, 15, 30])


def test_a_budget_shorter_than_the_first_interval_still_gets_one_poll(monkeypatch):
    done, polls, _ = _poll_times(
        monkeypatch, visible_after=99, unmined=True, seen=False, timeout_ms=500)
    assert (done, polls) == (False, [0.5])


# -- an outage: one grouped try, then single queries, then stop ----------------

#: Long enough for more than one group of six trapdoor batches.
_LONG_QUERY = " ".join(f"topic{i}word" for i in range(40))


def _timeout():
    return _http_error(504, RelayReadError)


def _record(vault, monkeypatch, fail):
    edge, client = vault
    calls: list = []

    async def relay_query(gql, variables, chain=None):
        calls.append((gql, variables))
        await asyncio.sleep(0)  # as over a network: others run meanwhile
        if fail(gql):
            raise _timeout()
        return await edge.query(gql, variables)

    client._relay.query_subgraph = relay_query
    run = lambda: asyncio.run(  # noqa: E731
        client.recall(_LONG_QUERY, query_embedding=_embedding(_LONG_QUERY), top_k=20, max_candidates=100)
    )
    return run, calls


def _is_index_query(gql: str) -> bool:
    return "SearchByBlindIndex" in gql or "blindIndexes" in gql


def _is_broadened(gql: str) -> bool:
    return gql in (operations.BROADENED_SEARCH_QUERY, operations.BROADENED_SEARCH_QUERY_NO_EMBEDDING)


def test_a_relay_that_always_times_out_gets_one_group_its_chunks_and_the_broadened_query(vault, monkeypatch):
    run, calls = _record(vault, monkeypatch, lambda gql: True)
    with pytest.raises(RelayReadError):
        run()
    assert len(calls) == 8
    assert "SearchByBlindIndexGroup" in calls[0][0]
    assert sum(_is_broadened(g) for g, _ in calls) == 1
    assert [v["trapdoors"] for _, v in calls[1:] if "trapdoors" in v] == _chunks_of(*calls[0])


def test_index_queries_that_time_out_still_give_recent_memories(vault, monkeypatch):
    run, calls = _record(vault, monkeypatch, _is_index_query)
    assert run()
    assert len(calls) == 8
    assert sum(_is_broadened(g) for g, _ in calls) == 1
    assert sum("SearchByBlindIndexGroup" in g for g, _ in calls) == 1


def test_after_a_failed_group_the_other_chunks_are_asked_one_by_one(vault, monkeypatch):
    run, calls = _record(vault, monkeypatch, lambda gql: False)
    healthy = [r.id for r in run()]
    assert sum("SearchByBlindIndexGroup" in g for g, _ in calls) > 1
    every_chunk = [c for call in calls for c in _chunks_of(*call)]

    run, calls = _record(vault, monkeypatch, lambda gql: "SearchByBlindIndexGroup" in gql)
    assert [r.id for r in run()] == healthy
    assert sum("SearchByBlindIndexGroup" in g for g, _ in calls) == 1
    assert sum(_is_broadened(g) for g, _ in calls) == 1
    singles = [v["trapdoors"] for _, v in calls if "trapdoors" in v]
    assert singles == every_chunk


def test_one_answering_chunk_of_the_fallback_keeps_the_other_groups_asked(vault, monkeypatch):
    run, calls = _record(vault, monkeypatch, lambda gql: False)
    run()
    every_chunk = [c for call in calls for c in _chunks_of(*call)]

    first_single: list = []

    def fail(gql):
        if _is_broadened(gql):
            return False
        if "SearchByBlindIndexGroup" in gql:
            return True
        first_single.append(gql)
        return 1 < len(first_single) <= 6  # only the first chunk of the fallback answers

    run, calls = _record(vault, monkeypatch, fail)
    assert run()
    assert [v["trapdoors"] for _, v in calls if "trapdoors" in v] == every_chunk
    assert sum(_is_broadened(g) for g, _ in calls) == 1


def test_one_chunk_is_never_grouped(vault, monkeypatch):
    monkeypatch.setattr(operations, "DEFAULT_TRAPDOOR_BATCH_SIZE", 10_000)
    run, calls = _record(vault, monkeypatch, lambda gql: False)
    assert run()
    assert not any("SearchByBlindIndexGroup" in g for g, _ in calls)
    assert sum("trapdoors" in v for _, v in calls) == 1


def test_an_outage_after_the_first_group_sends_no_grouped_request_for_queued_groups(vault, monkeypatch):
    monkeypatch.setattr(operations, "SEARCH_SUBQUERIES_PER_REQUEST", 2)
    monkeypatch.setattr(operations, "SEARCH_QUERY_CONCURRENCY", 1)
    run, calls = _record(vault, monkeypatch, lambda gql: False)
    healthy = [r.id for r in run()]
    groups = sum("SearchByBlindIndexGroup" in g for g, _ in calls)
    every_chunk = [c for call in calls for c in _chunks_of(*call)]
    assert groups > 3

    sent: list = []

    def fail(gql):
        if "SearchByBlindIndexGroup" not in gql:
            return False
        sent.append(gql)
        return len(sent) > 1  # the first group answers, then the outage starts

    run, calls = _record(vault, monkeypatch, fail)
    assert [r.id for r in run()] == healthy
    assert len(sent) == 2
    singles = [v["trapdoors"] for _, v in calls if "trapdoors" in v]
    assert sorted(singles) == sorted(every_chunk[2:])


def test_a_refusal_after_the_broadened_query_failed_leaves_no_task_behind(vault):
    edge, client = vault
    unretrieved: list = []

    async def relay_query(gql, variables, chain=None):
        if "SearchByBlindIndexGroup" in gql:
            raise _timeout()
        if _is_broadened(gql):
            raise _timeout()
        await asyncio.sleep(0)
        raise _http_error(429, RelayRateLimited)

    async def run():
        asyncio.get_running_loop().set_exception_handler(lambda _, c: unretrieved.append(c))
        client._relay.query_subgraph = relay_query
        with pytest.raises(RelayRateLimited):
            await client.recall(
                _LONG_QUERY, query_embedding=_embedding(_LONG_QUERY), top_k=20, max_candidates=100)
        gc.collect()

    asyncio.run(run())
    assert unretrieved == []


def test_a_refusal_ends_a_broadened_query_that_still_runs(vault):
    edge, client = vault
    ended: list = []

    async def relay_query(gql, variables, chain=None):
        if "SearchByBlindIndexGroup" in gql:
            raise _timeout()
        if _is_broadened(gql):
            try:
                await asyncio.sleep(60)
            finally:
                ended.append(gql)
        await asyncio.sleep(0)
        raise _http_error(429, RelayRateLimited)

    async def run():
        client._relay.query_subgraph = relay_query
        with pytest.raises(RelayRateLimited):
            await client.recall(
                _LONG_QUERY, query_embedding=_embedding(_LONG_QUERY), top_k=20, max_candidates=100)
        assert len(ended) == 1

    asyncio.run(run())
