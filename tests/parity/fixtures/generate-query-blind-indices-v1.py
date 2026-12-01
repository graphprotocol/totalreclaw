#!/usr/bin/env python3
"""Generate ``query-blind-indices-v1.json`` -- query stop-word filter parity fixture.

INDEPENDENT of the Rust core: standard-library Python only (hashlib, json).
It re-implements the contract of ``blind::generate_query_blind_indices``:
tokenize (lowercase, non-letter/number to space, split, drop tokens shorter
than 2), drop tokens in the stop list (the token, not the stem), fall back to
the unfiltered result when nothing remains, then word hash plus ``stem:`` hash
per kept token, deduplicated in token order.

What is NOT independent: the Porter stems. They are hand-written below (the
expected stem of each kept token) and every leg asserts its stemmer reproduces
them through the hashes.

Consumers: rust/totalreclaw-core/src/blind.rs (tests::query_parity_fixture),
tests/parity/query-blind-indices-parity.test.ts (WASM),
tests/parity/test_query_blind_indices_parity.py (PyO3).

Run from the repo root:  python3 tests/parity/fixtures/generate-query-blind-indices-v1.py
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

OUT = Path(__file__).with_name("query-blind-indices-v1.json")

STOP_WORDS = "i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it its itself they them their theirs themselves what which who whom this that these those am is are was were be been being have has had having do does did doing a an the and but if or because as until while of at by for with about against between into through during before after above below to from up down in out on off over under again further then once here there when where why how all any both each few more most other some such no nor not only own same so than too very s t can will just don should now d ll m o re ve y ain aren couldn didn doesn hadn hasn haven isn ma mightn mustn needn shan shouldn wasn weren won wouldn".split()


def sha(s: str) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def tokenize(text: str) -> list[str]:
    cleaned = re.sub(r"[^\w\s]|_", " ", text.lower())
    return [t for t in cleaned.split() if len(t) >= 2]


def indices(pairs: list[tuple[str, str]]) -> list[str]:
    out: list[str] = []
    for token, stem in pairs:
        for h in (sha(token), sha("stem:" + stem) if len(stem) >= 2 else None):
            if h is not None and h not in out:
                out.append(h)
    return out


# (name, query, hand-written (token, stem) pairs of the tokens that survive,
#  and whether the all-stop-word fallback applies)
VECTORS = [
    ("question words dropped", "what is my dog's name", [("dog", "dog"), ("name", "name")], False),
    ("contraction", "what's my dog's name", [("dog", "dog"), ("name", "name")], False),
    ("mixed case and one-char token", "Where did I put the BIKE keys", [("put", "put"), ("bike", "bike"), ("keys", "kei")], False),
    ("only stop words falls back", "who am I", [("who", "who"), ("am", "am")], True),
    ("portuguese collision no", "no trabalho", [("trabalho", "trabalho")], False),
    ("portuguese collision do", "do Pedro", [("pedro", "pedro")], False),
    ("dedup of shared stem", "running runs run", [("running", "run"), ("runs", "run"), ("run", "run")], False),
    ("plural stems", "cats and dogs", [("cats", "cat"), ("dogs", "dog")], False),
    ("negation word dropped", "not happy", [("happy", "happi")], False),
    ("empty", "", [], False),
    ("star", "*", [], False),
]


def main() -> None:
    vectors = []
    for name, query, pairs, fallback in VECTORS:
        toks = tokenize(query)
        kept = [t for t in toks if t not in STOP_WORDS]
        if fallback:
            assert not kept, name
        elif pairs:
            assert [p[0] for p in pairs] == kept, (name, kept)
        else:
            assert not toks, name
        vectors.append({
            "name": name,
            "query": query,
            "stem_inputs": [list(p) for p in pairs],
            "fallback_to_unfiltered": fallback,
            "expected": indices(pairs),
        })
    # The unfiltered result of the dropped-stop-word query must differ from the
    # filtered one (the filter is observable).
    full = indices([("what", "what"), ("is", "is"), ("my", "my"), ("dog", "dog"), ("name", "name")])
    doc = {
        "meta": {
            "fixture": "query-blind-indices-v1",
            "stop_words": STOP_WORDS,
            "stop_word_count": len(STOP_WORDS),
        },
        "vectors": vectors,
        "unfiltered_contrast": {"query": "what is my dog's name", "unfiltered": full},
    }
    OUT.write_text(json.dumps(doc, indent=2) + "\n")


if __name__ == "__main__":
    main()
