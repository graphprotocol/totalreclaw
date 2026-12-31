"""Within one store cycle a row's payload is loaded once. The index reads are
unchanged and still say which rows count."""
from __future__ import annotations

import asyncio

import totalreclaw.operations as operations
from totalreclaw.agent import lifecycle
from totalreclaw.agent.loop_runner import run_sync

OWNER = "0x" + "ab" * 20
OTHER = "0x" + "cd" * 20


class Relay:
    def __init__(self, live):
        self.live = list(live)  # row ids the index names now
        self.loaded: list = []
        self.index_reads = 0

    async def query_subgraph(self, gql, v, chain=None):
        if "ids" in v:
            self.loaded += v["ids"]
            return {"data": {"facts": [{"id": i, "encryptedBlob": "00", "isActive": True} for i in v["ids"]]}}
        if "trapdoors" in v:
            self.index_reads += 1
            return {"data": {"blindIndexes": [{"id": f"{i}-t", "fact": {"id": i}} for i in self.live]}}
        return {"data": {"facts": []}}


def _search(relay, owner=OWNER, embeddings=True):
    return run_sync(operations.search_facts("coffee", _keys(), owner, relay, include_embeddings=embeddings))


def _keys():
    from totalreclaw.crypto import derive_keys_from_mnemonic

    return derive_keys_from_mnemonic("abandon " * 11 + "about")


def _ids_given(monkeypatch):
    """The ids of the rows each search hands on to decryption."""
    seen: list = []
    real = operations._fact_ids.by_payload_id

    def spy(owner, rows):
        rows = list(rows)
        seen.append([r["id"] for r in rows])
        return real(owner, rows)

    monkeypatch.setattr(operations._fact_ids, "by_payload_id", spy)
    return seen


def test_a_cycle_loads_each_row_once_and_gives_the_same_rows(monkeypatch):
    seen = _ids_given(monkeypatch)
    steps = [["a", "b"], ["b", "c"], ["a", "c", "d"]]

    def run():
        relay = Relay([])
        for live in steps:
            relay.live = live
            _search(relay)
        return relay

    alone = run()
    plain, seen[:] = list(seen), []
    with operations.sharing_payloads():
        shared = run()
    assert seen == plain
    assert alone.loaded == ["a", "b", "b", "c", "a", "c", "d"]
    assert shared.loaded == ["a", "b", "c", "d"]
    assert shared.index_reads == alone.index_reads


def test_a_row_the_index_no_longer_names_is_not_offered(monkeypatch):
    seen = _ids_given(monkeypatch)
    relay = Relay(["a", "b"])
    with operations.sharing_payloads():
        _search(relay)
        relay.live = ["b"]  # forgotten in the middle of the cycle
        _search(relay)
    assert seen[-1] == ["b"]


def test_nothing_is_kept_between_cycles_or_accounts():
    relay = Relay(["a"])
    for owner in (OWNER, OTHER):
        with operations.sharing_payloads():
            _search(relay, owner)
    with operations.sharing_payloads():
        _search(relay)
    with operations.sharing_payloads():
        _search(relay, OWNER)
        _search(relay, OTHER)
    assert relay.loaded == ["a"] * 5
    assert operations._SHARED_ROWS.get() is None


def test_the_map_has_a_size_limit(monkeypatch):
    monkeypatch.setattr(operations, "MAX_SHARED_ROWS", 1)
    relay = Relay(["a", "b"])
    with operations.sharing_payloads():
        _search(relay)
        _search(relay)
    assert relay.loaded == ["a", "b", "b"]


def test_rows_without_vectors_are_not_shared():
    relay = Relay(["a"])
    with operations.sharing_payloads():
        _search(relay, embeddings=False)
        _search(relay)
    assert relay.loaded == ["a", "a"]


def test_work_the_cycle_left_running_shares_nothing():
    relay = Relay(["a"])

    async def main():
        search = lambda: operations.search_facts("coffee", _keys(), OWNER, relay)
        gate = asyncio.Event()

        async def later():
            await gate.wait()
            await search()
            await search()

        with operations.sharing_payloads():
            await search()
            task = asyncio.create_task(later())
        gate.set()
        await task

    run_sync(main())
    assert relay.loaded == ["a"] * 3


def test_auto_extract_is_one_cycle(monkeypatch):
    inside: list = []

    class State:
        def __getattr__(self, name):
            inside.append(operations._SHARED_ROWS.get() is not None)
            raise RuntimeError("stop here")

    try:
        lifecycle.auto_extract(State())
    except RuntimeError:
        pass
    assert inside[:1] == [True]
    assert operations._SHARED_ROWS.get() is None
