//! The Smart Account address of an owner (Rust leg).
//!
//! Fixture: `tests/parity/fixtures/account-address-v1.json`. Siblings:
//! tests/parity/account-address-parity.test.ts (WASM) and
//! tests/parity/test_account_address_parity.py (PyO3).
use serde_json::Value;
use totalreclaw_core::account_address::smart_account_address;

const FIXTURE: &str = include_str!("../../../tests/parity/fixtures/account-address-v1.json");

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("account-address-v1.json parses")
}

#[test]
fn addresses_match_the_chain() {
    let fixture = fixture();
    let vectors = fixture["vectors"].as_array().unwrap();
    assert!(vectors.len() >= 5);
    for vector in vectors {
        let owner = vector["owner"].as_str().unwrap();
        let want = vector["smart_account"].as_str().unwrap();
        for owner in [
            owner.to_string(),
            format!("0x{}", owner[2..].to_lowercase()),
            format!("0x{}", owner[2..].to_uppercase()),
        ] {
            assert_eq!(smart_account_address(&owner).unwrap(), want, "{owner}");
        }
    }
}

#[test]
fn what_is_not_an_address_is_refused() {
    let fixture = fixture();
    for owner in fixture["invalid_owners"].as_array().unwrap() {
        let error = smart_account_address(owner.as_str().unwrap()).unwrap_err();
        assert!(error.to_string().contains(fixture["error"].as_str().unwrap()), "{error}");
    }
}
