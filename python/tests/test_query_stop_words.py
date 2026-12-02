"""Query stop-word filter (internal plan 2026-12-01, phase P2).

Search queries drop English stop words before hashing word trapdoors; index
writes keep every word. These tests run against the real ``totalreclaw_core``
(>= 2.8.0rc3) and need no network.
"""

from __future__ import annotations

from unittest import mock

import pytest

from totalreclaw import crypto

from totalreclaw import operations
from totalreclaw.crypto import generate_blind_indices, generate_query_blind_indices


def _set(text: str) -> set[str]:
    return set(generate_blind_indices(text))


def test_query_indices_drop_stop_words() -> None:
    query = generate_query_blind_indices("what is my dog name")
    assert set(query) == _set("dog name")
    # The stop-word hashes are absent from the query set.
    for stop in ("what", "is", "my"):
        assert _set(stop).isdisjoint(query)


def test_write_indices_keep_stop_words() -> None:
    text = "what is my dog name"
    written = _set(text)
    for word in ("what", "is", "my", "dog", "name"):
        assert _set(word) <= written
    assert written == set(generate_blind_indices(text))


def test_kept_token_hashes_match_write_side() -> None:
    assert set(generate_query_blind_indices("dog")) == _set("dog")


def test_all_stop_word_query_falls_back_to_unfiltered() -> None:
    assert generate_query_blind_indices("who am I") == generate_blind_indices("who am I")


def test_empty_query_yields_nothing() -> None:
    assert generate_query_blind_indices("") == []


class _RecordingRelay:
    def __init__(self) -> None:
        self.trapdoors: set[str] = set()

    async def query_subgraph(self, gql: str, variables: dict) -> dict:
        self.trapdoors.update(variables.get("trapdoors") or [])
        return {"data": {"blindIndexes": [], "facts": []}}


async def _search(query: str) -> set[str]:
    relay = _RecordingRelay()
    keys = mock.Mock()
    keys.encryption_key = b"\x00" * 32
    with mock.patch.object(operations, "extract_query_entities", return_value=[]):
        await operations.search_facts(
            query=query,
            keys=keys,
            owner="0x" + "ab" * 20,
            relay=relay,  # type: ignore[arg-type]
            max_candidates=10,
            top_k=8,
        )
    return relay.trapdoors


@pytest.mark.asyncio
async def test_search_facts_sends_filtered_trapdoors() -> None:
    sent = await _search("what is my dog name")
    assert sent == _set("dog name")


@pytest.mark.asyncio
async def test_search_facts_all_stop_word_query_keeps_todays_trapdoors() -> None:
    sent = await _search("who am I")
    assert sent == _set("who am I")


def test_missing_core_function_raises_clear_error() -> None:
    fake_core = mock.Mock(spec=[])  # no generate_query_blind_indices attribute
    with mock.patch.object(crypto, "totalreclaw_core", fake_core):
        with pytest.raises(RuntimeError, match=r"totalreclaw-core>=2\.8\.0rc3"):
            crypto.generate_query_blind_indices("dog")
