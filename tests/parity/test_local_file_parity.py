"""Sealed local state files (#945) -- PyO3 leg.

Reads ``fixtures/local-file-v1.json`` (written by the independent
stdlib-Python generator) and asserts the PyO3 core opens every file, refuses
the wrong role, owner, key or a changed byte, and seals files the independent
implementation can open. Siblings: ``rust/totalreclaw-core/src/local_file.rs``
(Rust) and ``tests/parity/local-file-parity.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_local_file_parity.py -v
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest
import totalreclaw_core as core

FIXTURES = Path(__file__).parent / "fixtures"
FX = json.loads((FIXTURES / "local-file-v1.json").read_text())
KEY = bytes.fromhex(FX["encryption_key_hex"])
OTHER_OWNER = "0x" + "cd34" * 10

_spec = importlib.util.spec_from_file_location("local_file_ref", FIXTURES / "generate-local-file-v1.py")
ref = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ref)


@pytest.mark.parametrize("case", FX["cases"], ids=lambda c: c["name"])
def test_vectors(case):
    role, owner = case["role"], case["owner"]
    data, plaintext = bytes.fromhex(case["file_hex"]), bytes.fromhex(case["plaintext_hex"])
    assert core.local_file_version(data) == 1
    assert core.open_local_file(KEY, role, owner, data) == plaintext

    sealed = core.seal_local_file(KEY, role, owner, plaintext)
    assert sealed != data
    assert ref.open_(KEY, role, owner, sealed) == plaintext

    wrong = [(KEY, r, owner, data) for r in FX["subkeys_hex"] if r != role]
    wrong += [(KEY, role, OTHER_OWNER, data), (bytes(32), role, owner, data)]
    for at in (0, 4, 5, 29, len(data) - 1):
        bad = bytearray(data)
        bad[at] ^= 1
        wrong.append((KEY, role, owner, bytes(bad)))
    for args in wrong:
        with pytest.raises(ValueError):
            core.open_local_file(*args)


def test_invalid_input():
    owner = FX["cases"][0]["owner"]
    for bad in FX["invalid_owners"]:
        with pytest.raises(ValueError):
            core.seal_local_file(KEY, "pending-store", bad, b"x")
    for bad in FX["invalid_roles"]:
        with pytest.raises(ValueError):
            core.seal_local_file(KEY, bad, owner, b"x")
    with pytest.raises(ValueError):
        core.seal_local_file(b"short", "pending-store", owner, b"x")


def test_test_only_sealing_is_not_exported():
    assert not hasattr(core, "seal_with_nonce")
    assert core.local_file_version(b"c29tZQ==") is None
    assert core.local_file_version(b"\x89TRL\x02") == 2


def test_a_lone_surrogate_is_refused_without_the_text():
    owner = FX["cases"][0]["owner"]
    for role, bad_owner in (("pending-store", owner + "\udcff"), ("pending-store\udcff", owner)):
        for call in (core.seal_local_file, core.open_local_file):
            with pytest.raises(ValueError) as err:
                call(KEY, role, bad_owner, b"x")
            assert type(err.value) is ValueError
            assert owner not in repr(err.value) and "pending-store" not in repr(err.value)
