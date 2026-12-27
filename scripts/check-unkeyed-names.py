#!/usr/bin/env python3
"""Fail when a source file names an unkeyed tag or write function.

Core 3.0.0 has keyed search tags only (index scheme 1). These names are gone
from core; no client may keep one, or bring its own copy under the same name.

    python3 scripts/check-unkeyed-names.py
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent

# What ships. Not listed: `client/` (the self-hosted library, not part of V1)
# and `rust/totalreclaw-memory` (parked, built against the published core 2.9).
SOURCE_ROOTS = [
    "rust/totalreclaw-core/src",
    "python/src",
    "mcp/src",
    "skill/plugin",
    "skill-nanoclaw/src",
    "skill-nanoclaw/mcp",
    "app/src",
    "enclave",
]
SUFFIXES = {".rs", ".py", ".pyi", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
SKIP_DIRS = {"node_modules", "dist", "pkg", "target", "build", "__pycache__", ".venv", "tests", "test", "__tests__", "e2e"}
# `e2e` only as a word of its own: a file named after `e2ee` is shipped code.
TEST_FILE = re.compile(r"(\.test\.|\.spec\.|^test_|(^|[-_.])e2e[-_.])")

# The one exception, by exact path and name. The vault app is not ported yet and
# builds against its own pinned core. The app port removes this entry: the check
# fails as soon as the file no longer names one of these.
EXEMPT = {
    "app/src/lib/userop.ts": {"encodeFactProtobuf", "encodeTombstoneProtobuf"},
}

# `\b` on both sides: the `_keyed` / `Keyed` names do not match.
NAMES = [
    "generate_blind_indices", "generateBlindIndices",
    "generate_query_blind_indices", "generateQueryBlindIndices",
    "generate_search_trapdoors", "generateSearchTrapdoors",
    "generate_expansion_trapdoors", "generateExpansionTrapdoors",
    "prepare_fact", "prepareFact",
    "prepare_fact_with_decay_score", "prepareFactWithDecayScore",
    "prepare_fact_v1", "prepareFactV1",
    "prepare_tombstone", "prepareTombstone",
    "prepare_tombstone_v1", "prepareTombstoneV1",
    "encode_fact_protobuf", "encodeFactProtobuf",
    "encode_tombstone_protobuf", "encodeTombstoneProtobuf",
    "generate_content_fingerprint", "generateContentFingerprint",
    "compute_content_fingerprint", "computeContentFingerprint",
]
PATTERN = re.compile(r"\b(" + "|".join(NAMES) + r")\b")


def sources():
    for root in SOURCE_ROOTS:
        for path in sorted((ROOT / root).rglob("*")):
            parts = path.relative_to(ROOT).parts
            if path.suffix not in SUFFIXES or SKIP_DIRS.intersection(parts[:-1]):
                continue
            if TEST_FILE.search(path.name) or not path.is_file():
                continue
            yield path


def main() -> int:
    hits = []
    exempted = set()
    checked = 0
    for path in sources():
        checked += 1
        for number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            for match in PATTERN.finditer(line):
                file, name = path.relative_to(ROOT).as_posix(), match.group(1)
                if name in EXEMPT.get(file, ()):
                    exempted.add((file, name))
                else:
                    hits.append(f"{file}:{number}: {name}")
    if not checked:
        print("no source files found: the check looks in the wrong place")
        return 1
    for hit in hits:
        print(hit)
    stale = sorted({(file, name) for file, names in EXEMPT.items() for name in names} - exempted)
    for file, name in stale:
        print(f"{file}: no longer names {name}: remove it from EXEMPT in this script")
    print(f"{checked} source files, {len(hits)} use(s) of an unkeyed name, {len(exempted)} exempted")
    return 1 if hits or stale else 0


if __name__ == "__main__":
    sys.exit(main())
