"""Subgraph timestamps are integer-second strings (internal#806).

The Python client used to parse them as ISO 8601, failed silently, and left
``created_at`` at 0, so Hermes recall showed ``"date": ""``.
"""
from __future__ import annotations

import base64
import json
from datetime import datetime, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.crypto import derive_keys_from_mnemonic, encrypt
from totalreclaw.operations import search_facts
from totalreclaw.relay import RelayClient
from totalreclaw.subgraph_time import parse_subgraph_timestamp

MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"
# 2026-03-29 10:00:00 UTC
SECS = 1774778400


class TestParseSubgraphTimestamp:
    def test_digit_string(self):
        assert parse_subgraph_timestamp("1774778400") == SECS

    def test_int(self):
        assert parse_subgraph_timestamp(SECS) == SECS

    def test_float(self):
        assert parse_subgraph_timestamp(1774778400.5) == 1774778400.5

    def test_milliseconds(self):
        assert parse_subgraph_timestamp("1774778400000") == SECS
        assert parse_subgraph_timestamp(1774778400000) == SECS

    def test_iso_with_z(self):
        assert parse_subgraph_timestamp("2026-03-29T10:00:00.000Z") == SECS

    def test_iso_with_offset(self):
        assert parse_subgraph_timestamp("2026-03-29T12:00:00+02:00") == SECS

    def test_iso_naive_is_utc(self):
        assert parse_subgraph_timestamp("2026-03-29T10:00:00") == SECS

    @pytest.mark.parametrize(
        "raw", ["garbage", "", "   ", None, True, "nan", "-5", float("inf"), [], {}]
    )
    def test_unusable_is_zero(self, raw):
        assert parse_subgraph_timestamp(raw) == 0.0


def _relay_with(timestamp):
    keys = derive_keys_from_mnemonic(MNEMONIC)
    blob = encrypt("Pedro prefers dark mode", keys.encryption_key)
    blob_hex = "0x" + base64.b64decode(blob).hex()
    relay = AsyncMock(spec=RelayClient)
    relay.query_subgraph = AsyncMock(
        return_value={
            "data": {
                "blindIndexes": [
                    {
                        "id": "idx-1",
                        "fact": {
                            "id": "fact-1",
                            "encryptedBlob": blob_hex,
                            "encryptedEmbedding": None,
                            "decayScore": "0.5",
                            "timestamp": timestamp,
                            "isActive": True,
                            "contentFp": "abc",
                        },
                    }
                ]
            }
        }
    )
    return keys, relay


@pytest.mark.asyncio
@pytest.mark.parametrize("ts", [str(SECS), "2026-03-29T10:00:00.000Z"])
async def test_search_facts_sets_created_at(ts):
    keys, relay = _relay_with(ts)
    results = await search_facts(query="Pedro dark mode preferences", keys=keys, owner="0x1234", relay=relay)
    assert results and results[0].created_at == SECS


@pytest.mark.asyncio
async def test_real_subgraph_shape_reaches_hermes_recall_date():
    from totalreclaw.hermes.tools import recall

    keys, relay = _relay_with(str(SECS))
    results = await search_facts(query="Pedro dark mode preferences", keys=keys, owner="0x1234", relay=relay)
    assert results

    async def _recall(query, query_embedding=None, top_k=8, max_candidates=250, include_embeddings=True):
        return results

    client = MagicMock()
    client.recall = _recall
    state = MagicMock()
    state.get_client.return_value = client
    with patch("totalreclaw.embedding.get_embedding", side_effect=Exception("no model")):
        data = json.loads(await recall({"query": "dark mode"}, state))
    expected = datetime.fromtimestamp(SECS, tz=timezone.utc).strftime("%Y-%m-%d")
    assert data["memories"][0]["date"] == expected == "2026-03-29"
