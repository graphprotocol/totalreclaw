"""A `null` element in a stored vector must not stop the whole call.

WASM leg: tests/parity/broken-vector.test.ts. Python's `json.dumps` writes the
token `NaN` instead of `null`, which is not JSON: a client has to send `[]`.
"""

import json
import math

import pytest

core = pytest.importorskip("totalreclaw_core")

ROWS = json.dumps([
    {"id": "a", "text": "tea time", "embedding": [1.0, 0.0], "timestamp": "1"},
    {"id": "b", "text": "tea pot", "embedding": [None, 1.0], "timestamp": "1"},
])


@pytest.mark.parametrize(
    "results",
    [
        lambda: core.rerank("pot", [1.0, 0.0], ROWS, 2),
        lambda: core.rerank_with_config("pot", [1.0, 0.0], ROWS, 2, True, 1.5),
    ],
    ids=["rerank", "rerank_with_config"],
)
def test_rerank_reads_a_broken_vector_as_none(results):
    by_id = {r["id"]: r for r in json.loads(results())}
    assert by_id["b"]["cosine_score"] == 0.0
    assert by_id["b"]["bm25_score"] > 0.0


def test_a_broken_vector_is_no_duplicate():
    entries = json.dumps([{"id": "b", "embedding": [None, 1.0]}])
    assert core.find_best_near_duplicate("[1.0,0.0]", entries, 0.85) is None
    broken = json.dumps([{"id": "b", "text": "tea pot", "embedding": [None, 1.0]}])
    assert '"action":"store"' in core.decide_write("green tea", "[0.0,1.0]", broken, "auto")


def test_cosine_of_a_broken_vector_stays_unknown():
    assert math.isnan(core.cosine_similarity([math.nan, 1.0], [1.0, 0.0]))
