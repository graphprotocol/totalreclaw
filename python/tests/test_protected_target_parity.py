"""The plugin and the MCP server keep stored memories by the same rule as Hermes.

The cases are shared: tests/parity/fixtures/protected-target-v1.json.
"""

import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from totalreclaw.agent import lifecycle
from totalreclaw.operations import blob_source

FIXTURE = json.loads(
    (Path(__file__).parents[2] / "tests/parity/fixtures/protected-target-v1.json").read_text()
)


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=lambda c: c["name"])
def test_reason(case, monkeypatch):
    monkeypatch.setattr(lifecycle.curated_ledger, "curated_at", lambda _id: None)
    fact = SimpleNamespace(source=case["new_source"], text=case["new_text"])
    reason = lifecycle._protected_target_reason(
        fact, "id-1", case["target_text"], case["relation"], target_source=lambda: case["target_source"],
    )
    assert reason == case["reason"]


@pytest.mark.parametrize("case", FIXTURE["blob_source"], ids=lambda c: c["blob"])
def test_blob_source(case):
    assert blob_source(case["blob"]) == case["source"]
