"""Recall shows the day a memory is from, not the day of its last write."""
from __future__ import annotations

import base64
import json
from unittest import mock
from unittest.mock import AsyncMock, MagicMock

import pytest

from totalreclaw import operations
from totalreclaw.agent.recall import _format_recall_context
from totalreclaw.crypto import encrypt
from totalreclaw.hermes import tools

KEY = bytes(range(32))
#: 2026-12-27T10:00:00Z, the public date of the record.
RECORD = 1798365600
RECORD_DAY = "2026-12-27"


async def _search(inside: dict) -> list:
    blob = {"id": "f1", "text": "Ann keeps bees", "type": "claim", "source": "user",
            "schema_version": "1.0", "importance": 8, **inside}
    row = {
        "id": "f1", "encryptedBlob": "0x" + base64.b64decode(encrypt(json.dumps(blob), KEY)).hex(),
        "encryptedEmbedding": None, "decayScore": "0.9", "timestamp": str(RECORD),
        "createdAt": str(RECORD), "isActive": True,
    }

    class Relay:
        async def query_subgraph(self, gql, variables):
            return {"data": {"blindIndex": [{"id": "bi", "fact": row}], "facts": [row]}}

    keys = mock.Mock()
    keys.encryption_key = KEY
    with mock.patch.object(operations.blind_tags, "query_trapdoors", return_value=["td"]):
        return await operations.search_facts(
            query="bees", keys=keys, owner="0x" + "ab" * 20, relay=Relay(), max_candidates=10, top_k=8,
        )


async def _shown(results) -> tuple[str, str]:
    """``(date of the recall tool, the automatic recall block)``."""
    client = MagicMock()
    client.recall = AsyncMock(return_value=results)
    state = MagicMock()
    state.get_client.return_value = client
    state.get_recall_top_k.return_value = 8
    state.get_max_candidate_pool.return_value = 250
    out = json.loads(await tools.recall({"query": "bees"}, state))
    return out["memories"][0]["date"], _format_recall_context(results)


@pytest.mark.parametrize("inside,day", [
    ({"created_at": "2025-03-01T10:00:00.000Z"}, "2025-03-01"),     # imported
    ({"created_at": "2026-12-27T09:00:00.000Z"}, RECORD_DAY),       # written normally
    ({"ea": "2025-03-01T10:00:00Z"}, "2025-03-01"),                 # an old blob
    ({"created_at": "2025-03-01T10:00:00Z", "pin_status": "pinned"}, "2025-03-01"),  # a pinned copy
    ({}, RECORD_DAY),
    ({"created_at": "last spring"}, RECORD_DAY),
    ({"created_at": 12345}, RECORD_DAY),
    ({"created_at": "2099-01-01T00:00:00Z"}, RECORD_DAY),
    ({"created_at": "1999-12-31T23:59:59Z"}, RECORD_DAY),
])
async def test_the_date_that_is_shown(inside, day):
    results = await _search(inside)
    # The record's date stays what the ledger and the write guards read.
    assert results[0].created_at == RECORD
    tool_date, block = await _shown(results)
    assert tool_date == day
    assert day in block
    if day != RECORD_DAY:
        assert f"({RECORD_DAY}" not in block and f"[{RECORD_DAY}" not in block


@pytest.mark.parametrize("scope,carried", [("work", {"scope": "work"}), ("unspecified", None), (None, None)])
async def test_a_search_result_carries_the_scope(scope, carried):
    [found] = await _search({"scope": scope} if scope else {})
    assert found.metadata == carried
