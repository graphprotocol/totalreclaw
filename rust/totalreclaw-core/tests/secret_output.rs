//! Debug output and error texts of key and bundle entry points hold no secret
//! value (#926). PyO3 and WASM legs: `tests/parity/`.

use totalreclaw_core::bundle::{bundle_to_json, derive_bundle_from_mnemonic, parse_bundle_v1};
use totalreclaw_core::crypto::{derive_keys_from_mnemonic, encrypt};
use totalreclaw_core::wallet::{derive_eoa, EthWallet};

// A public BIP-39 test vector (all-0x7f entropy): its words are distinctive.
const VECTOR: &str = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const ACCOUNT: &str = "0x0000000000000000000000000000000000000001";
/// Not hex: the first character a hex decoder would quote.
const BAD_HEX: &str = "ZZ00000000000000000000000000000000000000000000000000000000000000";

/// Both ways `{:?}` or a serialiser could show a key.
fn shows(text: &str, key: &[u8; 32]) -> bool {
    text.contains(&format!("{key:?}")) || text.contains(&hex::encode(key))
}

fn assert_hidden(text: String, keys: &[&[u8; 32]]) {
    for key in keys {
        assert!(!shows(&text, key), "a key is in the Debug output");
    }
    // The alternate form spreads arrays over lines.
    assert!(!text.contains("[\n"), "a byte array is in the Debug output");
}

#[test]
fn debug_of_derived_keys_hides_them() {
    let k = derive_keys_from_mnemonic(VECTOR).unwrap();
    let all = [&k.auth_key, &k.encryption_key, &k.dedup_key, &k.salt];
    assert_hidden(format!("{k:?}"), &all);
    assert_hidden(format!("{k:#?}"), &all);
}

#[test]
fn debug_of_a_wallet_hides_the_private_key() {
    let w = derive_eoa(VECTOR).unwrap();
    assert_hidden(format!("{w:?}"), &[&w.private_key]);
    assert_hidden(format!("{w:#?}"), &[&w.private_key]);
    assert!(format!("{w:?}").contains(&w.address));
}

#[test]
fn debug_of_a_bundle_and_its_parts_hides_the_keys() {
    let b = derive_bundle_from_mnemonic(VECTOR, 100, "test", ACCOUNT).unwrap();
    let v = &b.vault;
    let all = [
        &v.encryption_key,
        &v.dedup_key,
        &v.auth_key,
        &v.lsh_seed,
        b.signing.private_key(),
    ];
    for text in [
        format!("{b:?}"),
        format!("{b:#?}"),
        format!("{v:?}"),
        format!("{:?}", b.signing),
        format!("{:#?}", b.signing),
    ] {
        assert_hidden(text, &all);
    }
}

fn assert_fixed(text: String, expected: &str) {
    assert!(text.contains(expected), "{text}");
    assert!(!text.contains('Z') && !text.contains("position"), "{text}");
}

#[test]
fn a_bad_wallet_key_hex_is_not_quoted() {
    let json = format!(r#"{{"private_key":"{BAD_HEX}","address":"{ACCOUNT}"}}"#);
    let error = serde_json::from_str::<EthWallet>(&json).unwrap_err();
    assert_fixed(error.to_string(), "invalid private key hex");
}

#[cfg(feature = "managed")]
#[test]
fn a_bad_search_key_hex_is_not_quoted() {
    use totalreclaw_core::search::{decrypt_and_rerank, SubgraphFact};
    let fact: SubgraphFact =
        serde_json::from_value(serde_json::json!({"id": "1", "encryptedBlob": "0x00"})).unwrap();
    let error = decrypt_and_rerank(&[fact], "q", &[], BAD_HEX, 1).err().unwrap();
    assert_fixed(error.to_string(), "invalid encryption key hex");
}

#[cfg(feature = "managed")]
#[test]
fn a_bad_entry_point_hex_is_not_quoted() {
    use totalreclaw_core::userop::{hash_userop, UserOperationV7};
    let op: UserOperationV7 = serde_json::from_value(serde_json::json!({
        "sender": ACCOUNT, "nonce": "0x0", "callData": "0x", "callGasLimit": "0x1",
        "verificationGasLimit": "0x1", "preVerificationGas": "0x1", "maxFeePerGas": "0x1",
        "maxPriorityFeePerGas": "0x1", "signature": "0x"
    }))
    .unwrap();
    let error = hash_userop(&op, BAD_HEX, 100).unwrap_err();
    assert_fixed(error.to_string(), "invalid entry point hex");
}

#[test]
fn an_error_inside_signing_says_where() {
    let bundle = derive_bundle_from_mnemonic(VECTOR, 100, "test", ACCOUNT).unwrap();
    let good: serde_json::Value =
        serde_json::from_str(&bundle_to_json(&bundle).unwrap()).unwrap();
    let refused = |member: &str, field: &str, value: serde_json::Value| {
        let mut json = good.clone();
        json[member][field] = value;
        parse_bundle_v1(&json.to_string()).unwrap_err().to_string()
    };

    for text in [
        refused("signing", "address", 5.into()),
        refused("signing", "private_key", "00".into()),
        refused("signing", "extra", 5.into()),
    ] {
        assert!(text.contains(" in `signing`"), "{text}");
    }
    let text = refused("vault", "dedup_key", 5.into());
    assert!(!text.contains("signing"), "{text}");
}

#[test]
fn the_provisioned_by_message_has_matching_brackets() {
    let text = derive_bundle_from_mnemonic(VECTOR, 100, "Not A Slug", ACCOUNT)
        .unwrap_err()
        .to_string();
    assert_eq!(text.matches('(').count(), text.matches(')').count(), "{text}");
}

#[test]
fn no_argument_of_a_bundle_derivation_is_quoted() {
    for (by, account) in [(VECTOR, ACCOUNT), ("test", VECTOR)] {
        let text = derive_bundle_from_mnemonic(VECTOR, 100, by, account)
            .unwrap_err()
            .to_string();
        assert!(!text.contains("winner") && !text.contains("sausage"), "{text}");
    }
}

#[test]
fn every_encryption_takes_a_new_nonce() {
    let key = [7u8; 32];
    let all: std::collections::HashSet<String> =
        (0..64).map(|_| encrypt("same text", &key).unwrap()).collect();
    assert_eq!(all.len(), 64);
}

#[test]
fn encrypt_does_not_panic_without_a_random_source() {
    // `crypto.rs` tests the failure itself; this checks that `encrypt` takes
    // its nonce with the call that can report one.
    let source = include_str!("../src/crypto.rs");
    assert!(source.contains("OsRng.try_fill_bytes("));
    assert!(!source.contains("OsRng.fill_bytes("));
}
