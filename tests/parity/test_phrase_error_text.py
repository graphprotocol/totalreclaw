"""A refused phrase must not show up in the Python exception (#926) -- PyO3 leg.

Siblings: ``rust/totalreclaw-core/tests/phrase_error_text.rs`` (Rust) and
``tests/parity/phrase-error-text.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_phrase_error_text.py -v
"""
from __future__ import annotations

import json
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


SURROGATE_PHRASES = {
    "inside_a_word": VECTOR.replace("winner", "win\udcffner", 1),
    "as_an_extra_word": VECTOR + " \udcff",
    "at_the_end": VECTOR + "\udcff",
    "as_a_separator": VECTOR.replace(" ", "\udcff", 1),
}


@pytest.mark.parametrize("form", SURROGATE_PHRASES)
@pytest.mark.parametrize("name", CALLS)
def test_lone_surrogate_is_refused_without_the_phrase(name, form):
    """Refused by every entry point, the lenient one too.

    Never a ``UnicodeEncodeError``: that exception object holds the whole input.
    """
    error = refusal(name, SURROGATE_PHRASES[form])
    assert type(error) is ValueError
    assert str(error) == "invalid BIP-39 mnemonic: the phrase is not valid Unicode"
    assert error.args == (str(error),)
    assert error.__context__ is None and error.__cause__ is None
    assert not [w for w in WORDS if w in "".join(traceback.format_exception(error))]


BUNDLE_CALLS = {
    "parse_bundle_v1": core.parse_bundle_v1,
    "validate_bundle_v1": core.validate_bundle_v1,
}


@pytest.mark.parametrize("name", BUNDLE_CALLS)
def test_lone_surrogate_in_a_bundle_is_refused_without_the_bundle(name):
    """The bundle JSON holds private keys, and a ``UnicodeEncodeError`` holds
    its whole input. The surrogate sits where a lossy conversion would pass."""
    bundle = json.loads(core.derive_bundle_from_mnemonic(VECTOR, 100, "test", ACCOUNT))
    text = json.dumps(bundle).replace('"test"', '"test\udcff"')
    with pytest.raises(ValueError) as caught:
        BUNDLE_CALLS[name](text)
    error = caught.value
    assert type(error) is ValueError
    assert str(error) == "invalid input: the bundle JSON is not valid Unicode"
    assert error.args == (str(error),)
    assert error.__context__ is None and error.__cause__ is None
    printed = "".join(traceback.format_exception(error))
    assert bundle["signing"]["private_key"] not in printed
    assert bundle["vault"]["encryption_key"] not in printed


@pytest.mark.parametrize("argument", ["provisioned_by", "smart_account"])
def test_bundle_derivation_arguments_are_not_quoted(argument):
    """A lone surrogate, and a phrase passed in the wrong argument."""
    for value in (VECTOR + "\udcff", VECTOR):
        arguments = {"provisioned_by": "test", "smart_account": ACCOUNT, argument: value}
        with pytest.raises(ValueError) as caught:
            core.derive_bundle_from_mnemonic(VECTOR, 100, **arguments)
        error = caught.value
        assert type(error) is ValueError
        text = "\n".join(
            [str(error), repr(error), repr(error.args), "".join(traceback.format_exception(error))]
        )
        assert not [w for w in WORDS if w in text]
