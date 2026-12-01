"""Fact ids on DataEdge V1 and V2 -- PyO3 leg.

Fixture ``tests/parity/fixtures/fact-ids-v1.json``. Siblings:
``rust/totalreclaw-core/tests/fact_ids_parity.rs`` (Rust) and
``tests/parity/fact-ids-parity.test.ts`` (WASM, executes the real mapping).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_fact_ids_parity.py -v
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import totalreclaw_core as core

FX = json.loads((Path(__file__).parent / "fixtures" / "fact-ids-v1.json").read_text(encoding="utf-8"))
OWNER, FACT_ID = FX["lookup_owner"], FX["lookup_id"]


def check(fn, args, want):
    if isinstance(want, dict):
        with pytest.raises(ValueError, match=re.escape(want["error"])):
            fn(*args)
    else:
        assert fn(*args) == want


@pytest.mark.parametrize("c", FX["cases"], ids=lambda c: c["name"])
def test_cases(c):
    args = (c["owner"], c["id"])
    check(core.to_subgraph_id, args, c["subgraph_id"])
    check(core.to_payload_id, args, c["payload_id"])
    check(core.lookup_ids, args, c["lookup_ids"])


@pytest.mark.parametrize("owner", FX["invalid_owners"])
def test_invalid_owner(owner):
    want = {"error": "owner is not an address"}
    for fn in (core.to_subgraph_id, core.to_payload_id, core.lookup_ids):
        check(fn, (owner, "f1"), want)
    check(core.select_fact_row, (owner, "f1", '{"facts":[]}'), want)
    check(core.confirm_lookup_parse, (owner, "f1", '{"facts":[]}'), want)


@pytest.mark.parametrize("r", FX["lookup_responses"], ids=lambda r: r["name"])
def test_lookup_responses(r):
    want = r["state"] if "state" in r else {"error": r["error"]}
    for fact_id in (FACT_ID, core.to_subgraph_id(OWNER, FACT_ID)):
        check(core.confirm_lookup_parse, (OWNER, fact_id, json.dumps(r["response"])), want)
        args = (OWNER, fact_id, json.dumps(r["response"]))
        if "error" in r:
            check(core.select_fact_row, args, want)
        elif r["row_index"] is None:
            assert core.select_fact_row(*args) is None
        else:
            rows = r["response"].get("data", r["response"])["facts"]
            assert core.select_fact_row(*args) == json.dumps(rows[r["row_index"]])


def test_lookup_query():
    assert "id_in: $ids, owner: $owner }" in core.confirm_lookup_query()
