"""A refused phrase must not show up in the Python exception (#926) -- PyO3 leg.

Siblings: ``rust/totalreclaw-core/tests/phrase_error_text.rs`` (Rust) and
``tests/parity/phrase-error-text.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_phrase_error_text.py -v
"""
from __future__ import annotations

import traceback

import pytest
import totalreclaw_core as core

# A public BIP-39 test vector (all-0x7f entropy): its words are distinctive.
VECTOR = "legal winner thank year wave sausage worth useful legal winner thank yellow"
WRONG = "qzxvbnm"
WORDS = (WRONG, "winner", "sausage", "yellow")
ACCOUNT = "0x0000000000000000000000000000000000000001"

CALLS = {
    "derive_keys_from_mnemonic": lambda p: core.derive_keys_from_mnemonic(p),
    "derive_keys_from_mnemonic_lenient": lambda p: core.derive_keys_from_mnemonic_lenient(p),
    "derive_lsh_seed": lambda p: core.derive_lsh_seed(p, bytes(32)),
    "derive_eoa": lambda p: core.derive_eoa(p),
    "derive_eoa_address": lambda p: core.derive_eoa_address(p),
    "derive_bundle_from_mnemonic": lambda p: core.derive_bundle_from_mnemonic(p, 100, "test", ACCOUNT),
}


def with_wrong_word(index: int) -> str:
    words = VECTOR.split(" ")
    words[index] = WRONG
    return " ".join(words)


def refusal(name: str, phrase: str) -> ValueError:
    with pytest.raises(ValueError) as caught:
        CALLS[name](phrase)
    return caught.value


@pytest.mark.parametrize("name", CALLS)
def test_no_word_of_the_phrase_in_the_exception(name):
    for index in (0, 5, 11):
        error = refusal(name, with_wrong_word(index))
        assert type(error) is ValueError
        text = "\n".join(
            [str(error), repr(error), repr(error.args), "".join(traceback.format_exception(error))]
        )
        assert not [w for w in WORDS if w in text]


@pytest.mark.parametrize("name", CALLS)
def test_one_message_for_every_position(name):
    assert len({str(refusal(name, with_wrong_word(i))) for i in range(12)}) == 1
