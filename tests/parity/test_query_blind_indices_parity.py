"""Query stop-word filter (``generate_query_blind_indices``) -- PyO3 leg.

Reads ``fixtures/query-blind-indices-v1.json`` (written by the independent
stdlib-Python generator) and asserts the PyO3 core reproduces every vector,
keeps ``generate_blind_indices`` unfiltered, and drops the whole stop list.
Siblings: ``rust/totalreclaw-core/src/blind.rs`` (Rust) and
``tests/parity/query-blind-indices-parity.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_query_blind_indices_parity.py -v
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

import totalreclaw_core as core

FX = json.loads((Path(__file__).parent / "fixtures" / "query-blind-indices-v1.json").read_text())


def _sha(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def test_vectors():
    for v in FX["vectors"]:
        assert core.generate_query_blind_indices(v["query"]) == v["expected"], v["name"]
        if v["fallback_to_unfiltered"]:
            assert core.generate_blind_indices(v["query"]) == v["expected"], v["name"]


def test_write_path_unfiltered():
    c = FX["unfiltered_contrast"]
    assert core.generate_blind_indices(c["query"]) == c["unfiltered"]
    assert _sha("what") in core.generate_blind_indices("what")
    assert _sha("what") not in core.generate_query_blind_indices(c["query"])


def test_every_stop_word_is_dropped():
    base = core.generate_blind_indices("zebra")
    for w in FX["meta"]["stop_words"]:
        if len(w) < 2:
            continue
        assert core.generate_query_blind_indices(f"{w} zebra") == base, w


def test_non_stop_words_untouched():
    assert core.generate_query_blind_indices("Ananas zebra") == core.generate_blind_indices("Ananas zebra")
