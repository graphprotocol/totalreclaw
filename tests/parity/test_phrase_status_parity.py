"""Phrase status (#926) and derivation parity (#944) -- PyO3 leg.

``fixtures/phrase-status-v1.json`` and ``fixtures/phrase-canonical-v1.json``
come from the independent generator ``fixtures/generate-phrase-status-v1.py``.
``fixtures/phrase-derivation-frozen-v1.json`` holds what core 2.8.0 derives:
no derivation output may change. Siblings:
``rust/totalreclaw-core/tests/phrase_parity.rs`` (Rust) and
``tests/parity/phrase-status-parity.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_phrase_status_parity.py -v
"""
from __future__ import annotations

import hashlib
import json
import unicodedata
from pathlib import Path

import pytest
import totalreclaw_core as core

FIXTURES = Path(__file__).parent / "fixtures"


def load(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


STATUS = load("phrase-status-v1.json")
CANONICAL = load("phrase-canonical-v1.json")
FROZEN = load("phrase-derivation-frozen-v1.json")
KEYS = ("salt", "auth_key", "encryption_key", "dedup_key")


def attempt(call):
    try:
        return call()
    except ValueError:
        return None


def keys(result) -> dict:
    return {k: result[k].hex() for k in KEYS}


def eoa(phrase: str) -> dict:
    return json.loads(core.derive_eoa(phrase))


@pytest.mark.parametrize("case", STATUS["cases"], ids=lambda c: c["name"])
def test_phrase_status_and_canonical_phrase(case):
    assert core.phrase_status(case["phrase"]) == case["status"]
    assert core.canonical_phrase(case["phrase"]) == case["canonical"]


def test_lone_surrogate_is_classified_not_raised():
    # os.environ decodes non-UTF-8 bytes to lone surrogates. A UnicodeEncodeError
    # would carry the whole string, so the check never raises.
    assert core.phrase_status("abandon\udcff") == "invalid"
    # The number of replacement characters differs from WASM; only the class matters.
    assert core.canonical_phrase("abandon\udcff").startswith("abandon\ufffd")


def test_canonical_input_derives_the_independent_values():
    want = CANONICAL["canonical_input"]
    assert keys(core.derive_keys_from_mnemonic(want["phrase"])) == want["keys"]
    salt = bytes.fromhex(want["keys"]["salt"])
    assert core.derive_lsh_seed(want["phrase"], salt).hex() == want["lsh_seed"]
    assert eoa(want["phrase"]) == want["eoa"]


@pytest.mark.parametrize("form", CANONICAL["stored_forms"], ids=lambda f: f["form"])
def test_stored_form_derives_as_before(form):
    phrase, t_core = form["phrase"], form["t_core"]
    assert keys(core.derive_keys_from_mnemonic(phrase)) == t_core["keys"]
    salt = bytes.fromhex(t_core["keys"]["salt"])
    assert core.derive_lsh_seed(phrase, salt).hex() == t_core["lsh_seed"]
    assert eoa(phrase) == t_core["eoa"]
    assert core.canonical_phrase(phrase) == CANONICAL["canonical_input"]["phrase"]


@pytest.mark.parametrize("case", FROZEN["cases"], ids=lambda c: c["name"])
def test_no_derivation_output_changed(case):
    phrase, inputs = case["phrase"], FROZEN["meta"]["bundle_inputs"]
    strict = attempt(lambda: keys(core.derive_keys_from_mnemonic(phrase)))
    salt = bytes.fromhex(strict["salt"] if strict else FROZEN["meta"]["lsh_salt_when_strict_refuses"])

    def bundle():
        b = json.loads(
            core.derive_bundle_from_mnemonic(
                phrase, inputs["chain_id"], inputs["provisioned_by"], inputs["smart_account"]
            )
        )
        return {"vault": b["vault"], "signing": b["signing"]}

    got = {
        "strict": strict,
        "lenient": attempt(lambda: keys(core.derive_keys_from_mnemonic_lenient(phrase))),
        "lsh_seed": attempt(lambda: core.derive_lsh_seed(phrase, salt).hex()),
        "eoa": attempt(lambda: eoa(phrase)),
        "eoa_address": attempt(lambda: core.derive_eoa_address(phrase)),
        "bundle": attempt(bundle),
    }
    for field, value in got.items():
        assert value == case[field], field


def test_every_valid_end_gives_one_vault():
    """Every code point at either end of the phrase.

    ``valid`` only if the core path (core trim + PBKDF2) and the Python path
    (``str.strip()`` + NFKD + PBKDF2) both give the canonical vault.
    """
    want = CANONICAL["canonical_input"]
    valid_ends, splits = set(), []
    for cp in range(0x110000):
        if 0xD800 <= cp <= 0xDFFF:
            continue
        for phrase in (chr(cp) + want["phrase"], want["phrase"] + chr(cp)):
            if core.phrase_status(phrase) != "valid":
                continue
            valid_ends.add(cp)
            text = unicodedata.normalize("NFKD", phrase.strip())
            seed = hashlib.pbkdf2_hmac("sha512", text.encode(), b"mnemonic", 2048).hex()
            if keys(core.derive_keys_from_mnemonic(phrase)) != want["keys"] or seed != want["seed"]:
                splits.append(f"U+{cp:04X}")
    assert not splits
    assert len(valid_ends) == 24 and 0x20 in valid_ends and 0x85 not in valid_ends
