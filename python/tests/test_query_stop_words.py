"""Query stop-word filter (internal plan 2026-12-01, phase P2) on the keyed query path.

Search queries drop English stop words before tagging; index writes keep every
word. The tags come from ``totalreclaw.blind_tags`` (keyed, internal#573) and
the filter is ``BlindIndexer.query_stem_tags`` in core (core PR #910). Until
the ``totalreclaw-core`` pin carries it, the keyed query path tags every word
and the filter tests skip. These tests run against the real
``totalreclaw_core`` and need no network.
"""

from __future__ import annotations

from unittest import mock

import pytest
import totalreclaw_core as core

from totalreclaw import blind_tags
from totalreclaw import operations

needs_filter = pytest.mark.skipif(
    not hasattr(core.BlindIndexer, "query_stem_tags"),
    reason="installed totalreclaw-core has no BlindIndexer.query_stem_tags "
    "(core #910): the keyed query path tags every word until the pin carries it",
)


def _keys():
    keys = mock.Mock()
    keys.encryption_key = b"\x00" * 32
    keys.dedup_key = b"\x01" * 32
    return keys


def _query_tags(text: str) -> set[str]:
    return set(blind_tags.query_trapdoors(_keys(), text))


def _write_tags(text: str) -> set[str]:
    return set(blind_tags.fact_tags(_keys(), text))


@needs_filter
def test_query_tags_drop_stop_words() -> None:
    assert _query_tags("what is my dog name") == _write_tags("dog name")
    # The stop-word tags are absent from the query set.
    for stop in ("what", "is", "my"):
        assert _write_tags(stop).isdisjoint(_query_tags("what is my dog name"))


def test_write_tags_keep_stop_words() -> None:
    written = _write_tags("what is my dog name")
    for word in ("what", "is", "my", "dog", "name"):
        assert _write_tags(word) <= written


def test_kept_token_tags_match_write_side() -> None:
    assert _query_tags("dog") == _write_tags("dog")


@needs_filter
def test_all_stop_word_query_keeps_todays_tags() -> None:
    assert _query_tags("who am I") == _write_tags("who am I")


def test_empty_query_yields_nothing() -> None:
    assert blind_tags.query_trapdoors(_keys(), "") == []


class _RecordingRelay:
    def __init__(self) -> None:
        self.trapdoors: set[str] = set()

    async def query_subgraph(self, gql: str, variables: dict) -> dict:
        self.trapdoors.update(variables.get("trapdoors") or [])
        return {"data": {"blindIndexes": [], "facts": []}}


async def _search(query: str, **kw) -> set[str]:
    relay = _RecordingRelay()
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
    unkeyed = set(core.generate_query_blind_indices(query)) | set(core.generate_blind_indices(query))
    assert unkeyed.isdisjoint(sent)


@needs_filter
@pytest.mark.asyncio
async def test_search_facts_sends_filtered_trapdoors() -> None:
    sent = await _search("what is my dog name")
    assert sent == set(blind_tags.query_trapdoors(_keys(), "dog name"))


@needs_filter
@pytest.mark.asyncio
async def test_search_facts_all_stop_word_query_keeps_todays_trapdoors() -> None:
    sent = await _search("who am I")
    assert sent == set(blind_tags.query_trapdoors(_keys(), "who am I"))


@needs_filter
@pytest.mark.asyncio
async def test_search_facts_with_embedding_sends_filtered_trapdoors() -> None:
    """With a query embedding core builds the trapdoors; the filter still holds."""
    from totalreclaw.lsh import LSHHasher

    query = "what is my dog name"
    emb = [0.01 * (i % 7) - 0.03 for i in range(32)]
    sent = await _search(query, query_embedding=emb, lsh_hasher=LSHHasher(b"\x02" * 32, len(emb)))
    assert len(sent) > len(_write_tags("dog name"))  # stem tags and LSH bucket tags
    assert _write_tags("dog name") <= sent
    for stop in ("what", "is", "my"):
        assert _write_tags(stop).isdisjoint(sent)
