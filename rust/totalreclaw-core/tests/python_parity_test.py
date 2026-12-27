"""
Parity tests: totalreclaw_core (Rust/PyO3) vs totalreclaw (Python).

Runs both implementations against the same inputs and compares outputs
byte-for-byte. Requires both packages installed in the same environment.

Usage:
    cd rust/totalreclaw-core
    PYTHONPATH=../../python/src python tests/python_parity_test.py
"""
import json
import math
import os
import sys

# Rust implementation (PyO3)
import totalreclaw_core

# Python implementation
from totalreclaw.crypto import (
    DerivedKeys,
    compute_auth_key_hash as py_compute_auth_key_hash,
    decrypt as py_decrypt,
    derive_keys_from_mnemonic as py_derive_keys,
    derive_lsh_seed as py_derive_lsh_seed,
    encrypt as py_encrypt,
)
from totalreclaw.hermes.debrief import (
    parse_debrief_response as py_parse_debrief,
)

# ---------------------------------------------------------------------------
# Load test vectors
# ---------------------------------------------------------------------------

FIXTURES_DIR = os.path.join(os.path.dirname(__file__), "fixtures")
with open(os.path.join(FIXTURES_DIR, "crypto_vectors.json")) as f:
    VECTORS = json.load(f)

MNEMONIC = VECTORS["key_derivation"]["mnemonic"]


# ---------------------------------------------------------------------------
# Key derivation parity
# ---------------------------------------------------------------------------


def test_key_derivation_parity():
    """Same mnemonic produces identical keys from both implementations."""
    rust_keys = totalreclaw_core.derive_keys_from_mnemonic(MNEMONIC)
    py_keys = py_derive_keys(MNEMONIC)

    assert rust_keys["salt"] == py_keys.salt, "salt mismatch"
    assert rust_keys["auth_key"] == py_keys.auth_key, "auth_key mismatch"
    assert rust_keys["encryption_key"] == py_keys.encryption_key, "encryption_key mismatch"
    assert rust_keys["dedup_key"] == py_keys.dedup_key, "dedup_key mismatch"


def test_auth_key_hash_parity():
    """compute_auth_key_hash matches between Rust and Python."""
    rust_keys = totalreclaw_core.derive_keys_from_mnemonic(MNEMONIC)
    py_keys = py_derive_keys(MNEMONIC)

    rust_hash = totalreclaw_core.compute_auth_key_hash(rust_keys["auth_key"])
    py_hash = py_compute_auth_key_hash(py_keys.auth_key)
    assert rust_hash == py_hash, f"auth_key_hash mismatch: {rust_hash} != {py_hash}"


def test_lsh_seed_parity():
    """derive_lsh_seed matches between Rust and Python."""
    rust_keys = totalreclaw_core.derive_keys_from_mnemonic(MNEMONIC)
    py_keys = py_derive_keys(MNEMONIC)

    rust_lsh_seed = totalreclaw_core.derive_lsh_seed(MNEMONIC, rust_keys["salt"])
    py_lsh_seed = py_derive_lsh_seed(MNEMONIC, py_keys.salt)
    assert rust_lsh_seed == py_lsh_seed, "LSH seed mismatch"


# ---------------------------------------------------------------------------
# Cross-implementation encryption parity
# ---------------------------------------------------------------------------


def test_encrypt_rust_decrypt_python():
    """Encrypt with Rust, decrypt with Python."""
    rust_keys = totalreclaw_core.derive_keys_from_mnemonic(MNEMONIC)
    plaintext = "Cross-implementation test: Rust -> Python"
    encrypted = totalreclaw_core.encrypt(plaintext, rust_keys["encryption_key"])
    decrypted = py_decrypt(encrypted, rust_keys["encryption_key"])
    assert decrypted == plaintext, f"Rust->Python decrypt failed: {decrypted}"


def test_encrypt_python_decrypt_rust():
    """Encrypt with Python, decrypt with Rust."""
    py_keys = py_derive_keys(MNEMONIC)
    plaintext = "Cross-implementation test: Python -> Rust"
    encrypted = py_encrypt(plaintext, py_keys.encryption_key)
    decrypted = totalreclaw_core.decrypt(encrypted, py_keys.encryption_key)
    assert decrypted == plaintext, f"Python->Rust decrypt failed: {decrypted}"


def test_cross_encryption_unicode():
    """Cross-implementation encryption with Unicode text."""
    keys = totalreclaw_core.derive_keys_from_mnemonic(MNEMONIC)
    texts = [
        "Caf\u00e9 latte",
        "\u4f60\u597d\u4e16\u754c",
        "\U0001f680 Rocket science \U0001f30d",
        "\u00e9\u00e8\u00ea\u00eb \u00fc\u00f6\u00e4",
    ]
    for text in texts:
        # Rust -> Python
        enc_rust = totalreclaw_core.encrypt(text, keys["encryption_key"])
        dec_py = py_decrypt(enc_rust, keys["encryption_key"])
        assert dec_py == text, f"Rust->Python failed for: {text}"

        # Python -> Rust
        enc_py = py_encrypt(text, keys["encryption_key"])
        dec_rust = totalreclaw_core.decrypt(enc_py, keys["encryption_key"])
        assert dec_rust == text, f"Python->Rust failed for: {text}"


# ---------------------------------------------------------------------------
# Blind indices parity
# ---------------------------------------------------------------------------


def test_debrief_parse_parity():
    """parse_debrief_response matches between Rust and Python."""
    test_cases = [
        # Valid JSON
        json.dumps([
            {"text": "Session was about refactoring the auth module", "type": "summary", "importance": 8},
            {"text": "Migration to new API is still pending", "type": "context", "importance": 7},
        ]),
        # Empty array
        "[]",
        # Invalid JSON
        "not json",
        # With code fences
        '```json\n[{"text": "Summary of session work done today", "type": "summary", "importance": 8}]\n```',
        # Low importance filtered
        json.dumps([
            {"text": "Important item passes filter threshold", "type": "summary", "importance": 8},
            {"text": "Low importance item gets filtered out", "type": "context", "importance": 3},
        ]),
        # Default importance
        json.dumps([{"text": "Item without importance score value", "type": "summary"}]),
        # Invalid type defaults to context
        json.dumps([{"text": "Item with invalid type value here", "type": "fact", "importance": 7}]),
    ]

    for response in test_cases:
        rust_items = totalreclaw_core.parse_debrief_response(response)
        py_items = py_parse_debrief(response)

        assert len(rust_items) == len(py_items), (
            f"Debrief count mismatch for: {response}\n"
            f"  Rust: {len(rust_items)}, Python: {len(py_items)}"
        )

        for i, (r, p) in enumerate(zip(rust_items, py_items)):
            assert r["text"] == p.text, f"Debrief[{i}] text mismatch"
            assert r["type"] == p.type, f"Debrief[{i}] type mismatch"
            assert r["importance"] == p.importance, f"Debrief[{i}] importance mismatch"


def test_debrief_prompt_parity():
    """Debrief system prompt is identical between Rust and Python."""
    from totalreclaw.hermes.debrief import DEBRIEF_SYSTEM_PROMPT as PY_PROMPT
    rust_prompt = totalreclaw_core.get_debrief_system_prompt()
    assert rust_prompt == PY_PROMPT, "Debrief system prompt mismatch"


# ---------------------------------------------------------------------------
# Run all tests
# ---------------------------------------------------------------------------


if __name__ == "__main__":
    test_funcs = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    passed = 0
    failed = 0
    for fn in test_funcs:
        try:
            fn()
            passed += 1
            print(f"  PASS  {fn.__name__}")
        except Exception as e:
            failed += 1
            print(f"  FAIL  {fn.__name__}: {e}")

    print(f"\n{passed} passed, {failed} failed, {passed + failed} total")
    sys.exit(1 if failed else 0)
