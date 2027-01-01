"""pair-v2 seal parity vectors (PRD-04 DEP-1).

The SPA connect page seals with ``app/src/lib/connect/pair.ts``; the
gateway implementation here must open the same bytes and reproduce them
from the same inputs. Fixture: ``tests/parity/fixtures/pair-v2-seal-v1.json``
(RFC 7748 public test keys).
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from totalreclaw.pair.crypto import (
    decrypt_pairing_payload,
    derive_public_from_private,
    encrypt_pairing_payload,
)

FIXTURE = Path(__file__).resolve().parents[2] / "tests" / "parity" / "fixtures" / "pair-v2-seal-v1.json"


@pytest.fixture(scope="module")
def fx() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def test_fixture_public_keys_derive_from_private_keys(fx: dict) -> None:
    assert derive_public_from_private(fx["device_sk_b64"]) == fx["device_pk_b64"]
    assert derive_public_from_private(fx["enclave_sk_b64"]) == fx["enclave_pk_b64"]


@pytest.mark.parametrize("index", [0, 1])
def test_gateway_opens_spa_sealed_vector(fx: dict, index: int) -> None:
    v = fx["vectors"][index]
    plaintext = decrypt_pairing_payload(
        fx["enclave_sk_b64"], fx["device_pk_b64"], fx["sid"], v["nonce_b64"], v["ciphertext_b64"]
    )
    assert plaintext.decode("utf-8") == v["plaintext_utf8"]


@pytest.mark.parametrize("index", [0, 1])
def test_gateway_seal_reproduces_vector(fx: dict, index: int) -> None:
    v = fx["vectors"][index]
    nonce_b64, ciphertext_b64 = encrypt_pairing_payload(
        fx["device_sk_b64"], fx["enclave_pk_b64"], fx["sid"], v["plaintext_utf8"].encode("utf-8"), v["nonce_b64"]
    )
    assert (nonce_b64, ciphertext_b64) == (v["nonce_b64"], v["ciphertext_b64"])
