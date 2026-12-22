//! A refused phrase must not show up in the error (#926): no word of it, no
//! position, nothing the caller typed. The word count alone is allowed.
//!
//! Siblings: `tests/parity/phrase-error-text.test.ts` (WASM),
//! `tests/parity/test_phrase_error_text.py` (PyO3).

// The lenient function is deprecated; its errors are still tested here.
#![allow(deprecated)]

use serde_json::{json, Value};
use totalreclaw_core::bundle::{bundle_to_json, derive_bundle_from_mnemonic, parse_bundle_v1};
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

// ---------------------------------------------------------------------------
// Bundle errors. A phrase pasted into the wrong field must not come back.
// ---------------------------------------------------------------------------

const ACCOUNT: &str = "0x1234567890AbcdEF1234567890aBcdef12345678";

fn holds_a_phrase_word(error: &Error) -> bool {
    [error.to_string(), format!("{error:?}")]
        .iter()
        .any(|t| ["legal", "winner", "sausage", "yellow"].iter().any(|w| t.contains(w)))
}

/// Every path in `value`, the root included.
fn paths(value: &Value, here: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
    out.push(here.clone());
    if let Value::Object(map) = value {
        for (key, child) in map {
            here.push(key.clone());
            paths(child, here, out);
            here.pop();
        }
    }
}

fn at<'a>(value: &'a mut Value, path: &[String]) -> &'a mut Value {
    path.iter().fold(value, |v, key| &mut v[key.as_str()])
}

/// An owner-eoa bundle and a session-key one.
fn valid_bundles() -> Vec<Value> {
    let bundle = derive_bundle_from_mnemonic(VECTOR, 100, "test", ACCOUNT).unwrap();
    let owner: Value = serde_json::from_str(&bundle_to_json(&bundle).unwrap()).unwrap();
    let mut session = owner.clone();
    let address = session["signing"]["address"].clone();
    session["signing"]["kind"] = json!("session-key");
    session["signing"]["grant"] =
        json!({"account": ACCOUNT, "signer": address, "domain": {"chainId": 100}});
    for bundle in [&owner, &session] {
        parse_bundle_v1(&bundle.to_string()).unwrap();
    }
    vec![owner, session]
}

#[test]
fn no_bundle_parse_error_repeats_a_value_or_a_key() {
    let mut leaks = Vec::new();
    for bundle in valid_bundles() {
        let mut all = Vec::new();
        paths(&bundle, &mut Vec::new(), &mut all);
        for path in all {
            let mut cases = Vec::new();
            for value in [VECTOR.to_string(), format!("0x{VECTOR}")] {
                let mut changed = bundle.clone();
                *at(&mut changed, &path) = json!(value);
                cases.push(("value", changed));
            }
            if bundle.pointer(&path.iter().map(|k| format!("/{k}")).collect::<String>())
                .is_some_and(Value::is_object)
            {
                let mut changed = bundle.clone();
                at(&mut changed, &path)[VECTOR] = json!(1);
                cases.push(("key", changed));
            }
            for (kind, case) in cases {
                if let Err(error) = parse_bundle_v1(&case.to_string()) {
                    if holds_a_phrase_word(&error) {
                        leaks.push(format!("{kind} at {}: {error}", path.join(".")));
                    }
                }
            }
        }
    }
    assert!(leaks.is_empty(), "{}", leaks.join("\n"));
}

#[test]
fn no_bundle_derivation_error_repeats_an_argument() {
    for value in [VECTOR.to_string(), format!("0x{VECTOR}")] {
        for result in [
            derive_bundle_from_mnemonic(VECTOR, 100, &value, ACCOUNT),
            derive_bundle_from_mnemonic(VECTOR, 100, "test", &value),
        ] {
            let error = result.unwrap_err();
            assert!(!holds_a_phrase_word(&error), "{error}");
        }
    }
}

/// The message still says which field, what is wrong and how long it was.
#[test]
fn bundle_errors_name_the_field_and_the_length() {
    let owner = valid_bundles().remove(0);
    let text = |field: &str, key: &str, value: &str| {
        let mut changed = owner.clone();
        changed[field][key] = json!(value);
        parse_bundle_v1(&changed.to_string()).unwrap_err().to_string()
    };
    assert_eq!(
        text("account", "smart_account", "abc"),
        "invalid input: account.smart_account must be 0x-prefixed (length 3)"
    );
    assert_eq!(
        text("account", "smart_account", "0xabc"),
        "invalid input: account.smart_account is not a valid 20-byte hex address (length 5)"
    );
    assert_eq!(
        derive_bundle_from_mnemonic(VECTOR, 100, "test", "abc").unwrap_err().to_string(),
        "invalid input: smart_account is not a valid 20-byte hex address (length 3)"
    );
    // A wrong checksum is still shown: a valid address is not a phrase.
    let lower = ACCOUNT.to_ascii_lowercase();
    assert!(text("account", "smart_account", &lower).contains(&lower));
}
