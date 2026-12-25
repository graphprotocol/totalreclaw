"""The write gate for a confirmed replacement, on the cases shared with the MCP
server and the OpenClaw plugin."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from totalreclaw.write_gate import check_store, record_write

SHARED = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/replace-pinned-v1.json").read_text()
)


class _NoVault:
    pass


@pytest.mark.parametrize("case", SHARED["cases"], ids=[c["name"] for c in SHARED["cases"]])
@pytest.mark.asyncio
async def test_shared_case(case):
    client = _NoVault()
    record_write(client, "old", "User lives in Lisbon", [1, 0.05, 0], pinned=case["oldPinned"])
    for other in case["others"]:
        record_write(client, other["id"], other["text"], other["embedding"], pinned=other["pinned"])
    decision = await check_store(
        client, SHARED["text"], SHARED["embedding"], mode="explicit",
        exclude_ids=["old"], pinned_only=case["oldPinned"],
    )
    expect = case["expect"]
    assert decision.action == {"store": "store", "possible_duplicate": "confirm"}[expect["action"]]
    if "existing" in expect:
        assert decision.match.fact_id == expect["existing"]
