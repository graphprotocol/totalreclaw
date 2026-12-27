"""English stop words on the keyed path: core gives them no word tag, on writes
and queries alike (internal#573). Real ``totalreclaw_core``, no network.
"""

from __future__ import annotations

from unittest import mock

import pytest
import totalreclaw_core as core

from totalreclaw import blind_tags
from totalreclaw import operations


def _keys():
    keys = mock.Mock()
    keys.encryption_key = b"\x00" * 32
    keys.dedup_key = b"\x01" * 32
    return keys


def _query_tags(text: str) -> set[str]:
    return set(blind_tags.query_trapdoors(_keys(), text))


def _write_tags(text: str) -> set[str]:
    return set(blind_tags.fact_tags(_keys(), text))


def test_query_tags_drop_stop_words() -> None:
    assert _query_tags("what is my dog name") == _write_tags("dog name")


def test_stop_words_have_no_write_tag() -> None:
    assert _write_tags("what is my dog name") == _write_tags("dog name")


def test_kept_token_tags_match_write_side() -> None:
    assert _query_tags("dog") == _write_tags("dog")


@pytest.mark.parametrize("query", ["who am I", ""])
def test_no_word_tags_for_stop_words_or_nothing(query: str) -> None:
    assert blind_tags.query_trapdoors(_keys(), query) == []


class _RecordingRelay:
    def __init__(self) -> None:
        self.trapdoors: set[str] = set()
        self.queries: list[tuple[str, dict]] = []

    async def query_subgraph(self, gql: str, variables: dict) -> dict:
        self.queries.append((gql, variables))
        self.trapdoors.update(variables.get("trapdoors") or [])
        return {"data": {"blindIndexes": [], "facts": []}}


async def _search(query: str, relay=None, **kw) -> set[str]:
    relay = relay or _RecordingRelay()
    keys = _keys()
    with mock.patch.object(operations, "extract_query_entities", return_value=[]):
        await operations.search_facts(
            query=query,
            keys=keys,
            owner="0x" + "ab" * 20,
            relay=relay,  # type: ignore[arg-type]
            max_candidates=10,
            top_k=8,
            **kw,
        )
    return relay.trapdoors


@pytest.mark.asyncio
async def test_search_facts_sends_keyed_query_trapdoors() -> None:
    """The managed path sends what ``query_trapdoors`` gives, keyed: no unkeyed
    query or write hash reaches the wire."""
    query = "what is my dog name"
    sent = await _search(query)
    assert sent
    assert sent == set(blind_tags.query_trapdoors(_keys(), query))


@pytest.mark.asyncio
async def test_stop_word_query_sends_only_the_broadened_query() -> None:
    relay = _RecordingRelay()
    assert await _search("who am I", relay=relay) == set()
    assert [q for q, _v in relay.queries] == [operations.BROADENED_SEARCH_QUERY]


@pytest.mark.asyncio
async def test_search_facts_with_embedding_sends_filtered_trapdoors() -> None:
    """With a query embedding core builds the trapdoors; the filter still holds."""
    from totalreclaw.lsh import LSHHasher

    query = "what is my dog name"
    emb = [0.01 * (i % 7) - 0.03 for i in range(32)]
    sent = await _search(query, query_embedding=emb, lsh_hasher=LSHHasher(b"\x02" * 32, len(emb)))
    assert len(sent) > len(_write_tags("dog name"))  # stem tags and LSH bucket tags
    expected = blind_tags.query_trapdoors(
        _keys(), query, query_embedding=emb, lsh_hasher=LSHHasher(b"\x02" * 32, len(emb))
    )
    assert _write_tags("dog name") <= sent == set(expected)
