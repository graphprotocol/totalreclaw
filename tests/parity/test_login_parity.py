"""Owner-signed relay login (totalreclaw-relay#66) -- PyO3 leg.

Reads the shared fixture ``rust/totalreclaw-core/tests/fixtures/login_vectors.json``
(the same file the Rust native test pins) and asserts the PyO3 binding --
through its camelCase-JSON parse and bytes/hex marshaling, the layer the Rust
test bypasses -- reproduces the canonical message, digest and deterministic
(RFC-6979) signature byte-for-byte, recovers the owner, and rejects malformed
challenges (finding #2 / delimiter-injection class).

Siblings: rust/totalreclaw-core/src/login.rs ``golden_vectors_match`` (Rust) and
tests/parity/login-parity.test.ts (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_login_parity.py -v
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

import totalreclaw_core as core

FX = json.loads(
    (
        Path(__file__).parent.parent.parent
        / "rust"
        / "totalreclaw-core"
        / "tests"
        / "fixtures"
        / "login_vectors.json"
    ).read_text()
)
CJ = json.dumps(FX["challenge"])
PK = bytes.fromhex(FX["owner_private_key"].removeprefix("0x"))


def test_message_digest_signature_match_fixture():
    assert core.login_message(CJ) == FX["message"], "login message drift"
    assert "0x" + core.login_digest(CJ).hex() == FX["digest"], "login digest drift"
    assert "0x" + core.sign_login(CJ, PK).hex() == FX["signature"], "login signature drift"


def test_recovers_owner():
    sig = bytes.fromhex(FX["signature"].removeprefix("0x"))
    assert core.recover_login_signer(CJ, sig).lower() == FX["owner_address"].lower()


@pytest.mark.parametrize(
    "overrides",
    [
        {"domain": "api-staging.totalreclaw.xyz\nnonce: evil"},  # delimiter injection
        {"nonce": ""},  # empty nonce
        {"smartAccount": "garbage"},  # malformed address
        {"domain": ""},  # empty domain
    ],
)
def test_rejects_malformed(overrides):
    ch = dict(FX["challenge"])
    ch.update(overrides)
    with pytest.raises(Exception):
        core.sign_login(json.dumps(ch), PK)
