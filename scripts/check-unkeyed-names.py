#!/usr/bin/env python3
"""Fail when a source file names an unkeyed tag or write function.

Core 3.0.0 has keyed search tags only (index scheme 1). These names are gone
from core; no client may keep one, or bring its own copy under the same name.

    python3 scripts/check-unkeyed-names.py
"""

import pathlib
import re
import subprocess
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

# Not scanned, and nothing else: tests that no package contains, named one by one
# or by the suffix that the package excludes. No folder is skipped by its name.
TEST_SUFFIXES = {"skill/plugin": (".test.ts",), "app/src": (".test.ts", ".test.tsx")}
SKIP_FILES = {"skill/plugin/pocv2-e2e-test.ts"}  # excluded in skill/plugin/package.json

# The one exception, by exact path and name. The vault app is not ported yet and
# builds against its own pinned core. The app port removes this entry: the check
# fails as soon as the file no longer names one of these.
EXEMPT = {
    "app/src/lib/userop.ts": {"encodeFactProtobuf", "encodeTombstoneProtobuf"},
}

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
# A leading underscore or `py_` does not hide a name: a snake_case name counts
# after anything but a letter or digit, a camelCase name after anything but a
# letter. The `_keyed` / `Keyed` / `_v2` names do not match.
CAMEL = [n for n in NAMES if "_" not in n]
SNAKE = [n for n in NAMES if "_" in n]
PATTERN = re.compile(
    r"(?:(?<![A-Za-z])(?:" + "|".join(CAMEL) + r")|(?<![A-Za-z0-9])(?:" + "|".join(SNAKE) + r"))(?!_*[A-Za-z0-9])"
)


def sources(root):
    """The committed and the new files of one root. Build output is ignored by git."""
    listed = subprocess.run(
        ["git", "-C", str(ROOT), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", root],
        check=True,
        capture_output=True,
    ).stdout.decode()
    for name in sorted(filter(None, listed.split("\0"))):
        path = ROOT / name
        if path.suffix not in SUFFIXES or name in SKIP_FILES or name.endswith(TEST_SUFFIXES.get(root, ())):
            continue
        if path.is_file():
            yield path


def main() -> int:
    hits = []
    exempted = set()
    checked = 0
    empty = []
    for root, path in ((root, path) for root in SOURCE_ROOTS for path in list(sources(root)) or [None]):
        if path is None:
            empty.append(root)
            continue
        checked += 1
        for number, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            for match in PATTERN.finditer(line):
                file, name = path.relative_to(ROOT).as_posix(), match.group(0)
                if name in EXEMPT.get(file, ()):
                    exempted.add((file, name))
                else:
                    hits.append(f"{file}:{number}: {name}")
    for root in empty:
        print(f"{root}: no source files: moved or renamed? Fix SOURCE_ROOTS in this script")
    for hit in hits:
        print(hit)
    stale = sorted({(file, name) for file, names in EXEMPT.items() for name in names} - exempted)
    for file, name in stale:
        print(f"{file}: no longer names {name}: remove it from EXEMPT in this script")
    print(f"{checked} source files, {len(hits)} use(s) of an unkeyed name, {len(exempted)} exempted")
    return 1 if hits or stale or empty else 0


if __name__ == "__main__":
    sys.exit(main())
