//! A refused phrase must not show up in the error (#926): no word of it, no
//! position, nothing the caller typed. The word count alone is allowed.
//!
//! Siblings: `tests/parity/phrase-error-text.test.ts` (WASM),
//! `tests/parity/test_phrase_error_text.py` (PyO3).

use totalreclaw_core::bundle::derive_bundle_from_mnemonic;
use totalreclaw_core::crypto::{
    derive_keys_from_mnemonic, derive_keys_from_mnemonic_lenient, derive_lsh_seed,
    mnemonic_to_seed_bytes,
};
use totalreclaw_core::wallet::{derive_eoa, derive_eoa_address};
use totalreclaw_core::Error;

/// A public BIP-39 test vector (all-0x7f entropy): its words are distinctive.
const VECTOR: &str =
    "legal winner thank year wave sausage worth useful legal winner thank yellow";
/// Not in the wordlist.
const WRONG: &str = "qzxvbnm";

/// `VECTOR` with the word at `index` replaced by [`WRONG`].
fn with_wrong_word(index: usize) -> String {
    let mut words: Vec<&str> = VECTOR.split(' ').collect();
    words[index] = WRONG;
    words.join(" ")
}

/// Every strict entry point's error for `phrase`.
fn strict_errors(phrase: &str) -> Vec<(&'static str, Error)> {
    let account = "0x0000000000000000000000000000000000000001";
    vec![
        ("derive_keys_from_mnemonic", derive_keys_from_mnemonic(phrase).unwrap_err()),
        ("derive_lsh_seed", derive_lsh_seed(phrase, &[0u8; 32]).unwrap_err()),
        ("mnemonic_to_seed_bytes", mnemonic_to_seed_bytes(phrase).unwrap_err()),
        ("derive_eoa", derive_eoa(phrase).unwrap_err()),
        ("derive_eoa_address", derive_eoa_address(phrase).unwrap_err()),
        (
            "derive_bundle_from_mnemonic",
            derive_bundle_from_mnemonic(phrase, 100, "test", account).unwrap_err(),
        ),
    ]
}

fn all_errors(phrase: &str) -> Vec<(&'static str, Error)> {
    let mut errors = strict_errors(phrase);
    errors.push((
        "derive_keys_from_mnemonic_lenient",
        derive_keys_from_mnemonic_lenient(phrase).unwrap_err(),
    ));
    errors
}

#[test]
fn unknown_word_is_in_no_error() {
    for index in [0, 5, 11] {
        for (name, error) in all_errors(&with_wrong_word(index)) {
            assert!(matches!(error, Error::InvalidMnemonic(_)), "{name}: error type");
            for text in [error.to_string(), format!("{error:?}"), format!("{error:#?}")] {
                for word in [WRONG, "winner", "sausage", "yellow"] {
                    assert!(!text.contains(word), "{name}: the error holds a word of the phrase");
                }
            }
        }
    }
}

/// The same text whichever word is wrong, so it carries no position.
#[test]
fn unknown_word_error_does_not_depend_on_its_position() {
    for index in 0..12 {
        for (name, error) in strict_errors(&with_wrong_word(index)) {
            assert_eq!(
                error.to_string(),
                "invalid mnemonic: invalid BIP-39 mnemonic: mnemonic contains an unknown word",
                "{name}"
            );
        }
        assert_eq!(
            derive_keys_from_mnemonic_lenient(&with_wrong_word(index))
                .unwrap_err()
                .to_string(),
            "invalid mnemonic: a word is not in the BIP-39 English wordlist"
        );
    }
}

/// These messages hold at most the word count and did not change.
#[test]
fn other_refusals_keep_their_text() {
    let eleven = VECTOR.rsplit_once(' ').unwrap().0;
    assert_eq!(
        derive_keys_from_mnemonic(eleven).unwrap_err().to_string(),
        "invalid mnemonic: invalid BIP-39 mnemonic: mnemonic has an invalid word count: 11. \
         Word count must be 12, 15, 18, 21, or 24"
    );
    assert_eq!(
        derive_keys_from_mnemonic_lenient(eleven).unwrap_err().to_string(),
        "invalid mnemonic: expected 12 or 24 words, got 11"
    );
    let bad_checksum = vec!["abandon"; 12].join(" ");
    assert_eq!(
        derive_keys_from_mnemonic(&bad_checksum).unwrap_err().to_string(),
        "invalid mnemonic: invalid BIP-39 mnemonic: the mnemonic has an invalid checksum"
    );
}
