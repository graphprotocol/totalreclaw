//! Phrase status (#926) and derivation parity (#944) — Rust leg.
//!
//! Fixtures in `tests/parity/fixtures/`:
//! - `phrase-status-v1.json`, `phrase-canonical-v1.json`: written by the
//!   independent generator `generate-phrase-status-v1.py`.
//! - `phrase-derivation-frozen-v1.json`: the outputs of `@totalreclaw/core`
//!   2.8.0, the last release before #926. No derivation output may change.
//!
//! Siblings: `tests/parity/phrase-status-parity.test.ts` (WASM),
//! `tests/parity/test_phrase_status_parity.py` (PyO3).

// The lenient derivation is deprecated but must keep its output (#926).
#![allow(deprecated)]

use serde_json::{json, Value};
use totalreclaw_core::bundle::{bundle_to_json, derive_bundle_from_mnemonic};
use totalreclaw_core::crypto::{
    canonical_phrase, derive_keys_from_mnemonic, derive_keys_from_mnemonic_lenient,
    derive_lsh_seed, mnemonic_to_seed_bytes, phrase_status, DerivedKeys, PhraseStatus,
};
use totalreclaw_core::wallet::{derive_eoa, derive_eoa_address};

const STATUS: &str = include_str!("../../../tests/parity/fixtures/phrase-status-v1.json");
const CANONICAL: &str = include_str!("../../../tests/parity/fixtures/phrase-canonical-v1.json");
const FROZEN: &str = include_str!("../../../tests/parity/fixtures/phrase-derivation-frozen-v1.json");

fn parse(s: &str) -> Value {
    serde_json::from_str(s).unwrap()
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or_else(|| panic!("fixture field {key}"))
}

fn keys_json(keys: &DerivedKeys) -> Value {
    json!({
        "salt": hex::encode(keys.salt),
        "auth_key": hex::encode(keys.auth_key),
        "encryption_key": hex::encode(keys.encryption_key),
        "dedup_key": hex::encode(keys.dedup_key),
    })
}

fn eoa_json(phrase: &str) -> Option<Value> {
    derive_eoa(phrase)
        .ok()
        .map(|w| json!({"address": w.address, "private_key": hex::encode(w.private_key)}))
}

#[test]
fn phrase_status_and_canonical_phrase_match_the_fixture() {
    for case in parse(STATUS)["cases"].as_array().unwrap() {
        let (name, phrase) = (text(case, "name"), text(case, "phrase"));
        let status = phrase_status(phrase);
        assert_eq!(status.as_str(), text(case, "status"), "status: {name}");
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            case["status"],
            "serde form: {name}"
        );
        let canonical = canonical_phrase(phrase);
        assert_eq!(canonical, text(case, "canonical"), "canonical: {name}");
        assert_eq!(canonical_phrase(&canonical), canonical, "idempotent: {name}");
    }
}

/// The gate and strict derivation agree: a phrase is `valid` or
/// `non_canonical_whitespace` exactly when strict derivation accepts it.
#[test]
fn phrase_status_agrees_with_strict_derivation() {
    for case in parse(STATUS)["cases"].as_array().unwrap() {
        let phrase = text(case, "phrase");
        let usable = matches!(
            phrase_status(phrase),
            PhraseStatus::Valid | PhraseStatus::NonCanonicalWhitespace
        );
        assert_eq!(
            derive_keys_from_mnemonic(phrase).is_ok(),
            usable,
            "{}",
            text(case, "name")
        );
    }
}

/// `valid` may have ordinary whitespace at its ends, and nothing else.
/// U+0085 is whitespace in Rust, but JavaScript `trim()` keeps it, so a phrase
/// with it at an end would derive another vault there.
#[test]
fn only_ordinary_whitespace_at_the_ends_is_valid() {
    let phrase = text(&parse(CANONICAL)["canonical_input"], "phrase").to_string();
    let ends = |c: char| [format!("{c}{phrase}"), format!("{phrase}{c}")];
    for p in ends('\u{0085}') {
        assert_eq!(phrase_status(&p), PhraseStatus::NonCanonicalWhitespace);
    }
    // Trimmed by JavaScript (U+FEFF) or Python (U+001C..U+001F) but not by
    // Rust, or by none of them.
    for c in ['\u{FEFF}', '\u{001C}', '\u{001D}', '\u{001E}', '\u{001F}', '\u{180E}', '\u{200B}'] {
        for p in ends(c) {
            assert_eq!(phrase_status(&p), PhraseStatus::Invalid, "U+{:04X}", c as u32);
        }
    }
    for c in ('\0'..=char::MAX).filter(|c| c.is_whitespace() && *c != '\u{0085}') {
        for p in ends(c) {
            assert_eq!(phrase_status(&p), PhraseStatus::Valid, "U+{:04X}", c as u32);
        }
    }
}

#[test]
fn canonical_phrase_collapses_every_kind_of_spacing() {
    for input in [
        "a\tb\tc",
        "a\nb\r\nc",
        "a  b    c",
        "a\u{00A0}b\u{00A0}c",
        "  \ta b c \n",
        "a\u{0085}b\u{2028}c",
    ] {
        assert_eq!(canonical_phrase(input), "a b c", "{input:?}");
    }
    assert_eq!(canonical_phrase(""), "");
    // No case folding, and zero-width characters are not whitespace.
    assert_eq!(canonical_phrase("A\u{200B}b"), "A\u{200B}b");
    assert_eq!(canonical_phrase("\u{FEFF}a"), "\u{FEFF}a");
}

#[test]
fn canonical_input_derives_the_independent_values() {
    let fx = parse(CANONICAL);
    let want = &fx["canonical_input"];
    let phrase = text(want, "phrase");
    let keys = derive_keys_from_mnemonic(phrase).unwrap();
    assert_eq!(keys_json(&keys), want["keys"]);
    assert_eq!(
        keys_json(&derive_keys_from_mnemonic_lenient(phrase).unwrap()),
        want["keys"]
    );
    assert_eq!(
        hex::encode(mnemonic_to_seed_bytes(phrase).unwrap()),
        text(want, "seed")
    );
    assert_eq!(
        hex::encode(derive_lsh_seed(phrase, &keys.salt).unwrap()),
        text(want, "lsh_seed")
    );
    assert_eq!(eoa_json(phrase).unwrap(), want["eoa"]);
}

/// A stored phrase derives exactly as it did before #926, and its canonical
/// form derives the single-space values.
#[test]
fn stored_forms_derive_as_before() {
    let fx = parse(CANONICAL);
    let single = text(&fx["canonical_input"], "phrase");
    let forms = fx["stored_forms"].as_array().unwrap();
    assert_eq!(forms.len(), 4);
    for form in forms {
        let (name, phrase) = (text(form, "form"), text(form, "phrase"));
        let keys = derive_keys_from_mnemonic(phrase).unwrap();
        assert_eq!(keys_json(&keys), form["t_core"]["keys"], "keys: {name}");
        assert_eq!(
            hex::encode(derive_lsh_seed(phrase, &keys.salt).unwrap()),
            text(&form["t_core"], "lsh_seed"),
            "lsh seed: {name}"
        );
        assert_eq!(eoa_json(phrase).unwrap(), form["t_core"]["eoa"], "eoa: {name}");
        assert_eq!(canonical_phrase(phrase), single, "canonical: {name}");
    }
}

#[test]
fn no_derivation_output_changed_since_the_last_release() {
    let fx = parse(FROZEN);
    let inputs = &fx["meta"]["bundle_inputs"];
    let zero_salt: [u8; 32] = hex::decode(text(&fx["meta"], "lsh_salt_when_strict_refuses"))
        .unwrap()
        .try_into()
        .unwrap();
    let cases = fx["cases"].as_array().unwrap();
    assert!(cases.len() >= 58);
    for case in cases {
        let (name, phrase) = (text(case, "name"), text(case, "phrase"));
        let strict = derive_keys_from_mnemonic(phrase).ok();
        let salt = strict.as_ref().map_or(zero_salt, |k| k.salt);

        let got = json!({
            "strict": strict.as_ref().map(keys_json),
            "lenient": derive_keys_from_mnemonic_lenient(phrase).ok().map(|k| keys_json(&k)),
            "lsh_seed": derive_lsh_seed(phrase, &salt).ok().map(hex::encode),
            "eoa": eoa_json(phrase),
            "eoa_address": derive_eoa_address(phrase).ok(),
            "bundle": derive_bundle_from_mnemonic(
                phrase,
                inputs["chain_id"].as_u64().unwrap(),
                text(inputs, "provisioned_by"),
                text(inputs, "smart_account"),
            )
            .ok()
            .map(|b| {
                let v: Value = serde_json::from_str(&bundle_to_json(&b).unwrap()).unwrap();
                json!({"vault": v["vault"], "signing": v["signing"]})
            }),
        });
        for field in ["strict", "lenient", "lsh_seed", "eoa", "eoa_address", "bundle"] {
            // `null` in the fixture: the release refused it, and so must this.
            assert_eq!(got[field], case[field], "{field}: {name}");
        }
    }
}
