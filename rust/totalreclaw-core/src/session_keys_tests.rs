//! Expected bytes come from `cast` (Foundry), an encoder that is not ours.

use super::*;
use crate::userop::{executeBatchCall, keccak256_hash, ENTRYPOINT_ADDRESS};

const KEY: &str = "0x1111111111111111111111111111111111111111";
const TARGET: &str = "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6";
const ACCOUNT: &str = "0x2222222222222222222222222222222222222222";
const IMPLEMENTATION: &str = "0x3333333333333333333333333333333333333333";
const END: u64 = 1_800_000_000;

/// `words` are 32-byte ABI words, written without their leading zeros.
fn abi(selector: &str, words: &[&str]) -> Vec<u8> {
    let mut out = hex::decode(selector).unwrap();
    for word in words {
        out.extend(hex::decode(format!("{word:0>64}")).unwrap());
    }
    out
}

fn bare(address: &str) -> String {
    address[2..].to_lowercase()
}

/// A padded `bytes` value: its length and its content.
fn tail(bytes: &[u8]) -> Vec<u8> {
    let mut out = abi("", &[&format!("{:x}", bytes.len())]);
    out.extend_from_slice(bytes);
    out.resize(out.len() + (32 - bytes.len() % 32) % 32, 0);
    out
}

/// `execute(ACCOUNT, 0, inner)`.
fn to_itself(inner: &[u8]) -> Vec<u8> {
    let mut out = abi("b61d27f6", &[&bare(ACCOUNT), "0", "60"]);
    out.extend(tail(inner));
    out
}

fn add_inner() -> Vec<u8> {
    abi("3530dfba", &[&bare(KEY), &bare(TARGET), "6b49d200"])
}

#[test]
fn add_is_a_call_of_the_account_to_itself() {
    let got = encode_add_session_key(ACCOUNT, KEY, TARGET, END).unwrap();
    assert_eq!(got, to_itself(&add_inner()));
}

#[test]
fn the_first_add_goes_inside_the_upgrade() {
    let got =
        encode_upgrade_and_add_session_key(ACCOUNT, IMPLEMENTATION, KEY, TARGET, END).unwrap();
    let mut upgrade = abi("4f1ef286", &[&bare(IMPLEMENTATION), "40"]);
    upgrade.extend(tail(&add_inner()));
    assert_eq!(got, to_itself(&upgrade));
}

#[test]
fn revoke_is_a_call_of_the_account_to_itself() {
    let got = encode_revoke_session_key(ACCOUNT, KEY).unwrap();
    assert_eq!(got, to_itself(&abi("84f4fc6a", &[&bare(KEY)])));
}

#[test]
fn reads_and_factory_data() {
    assert_eq!(encode_get_session_keys(), abi("717493c7", &[]));
    assert_eq!(encode_get_session_key(KEY).unwrap(), abi("7a364461", &[&bare(KEY)]));
    assert_eq!(
        encode_create_account(KEY).unwrap(),
        abi("5fbfb9cf", &[&bare(KEY), "0"])
    );
    assert_eq!(
        encode_session_nonce_call(ACCOUNT, KEY).unwrap(),
        abi("35567e1a", &[&bare(ACCOUNT), &bare(KEY)])
    );
}

#[test]
fn bad_values_are_refused() {
    assert!(encode_add_session_key(ACCOUNT, "0x12", TARGET, END).is_err());
    assert!(encode_add_session_key("x", KEY, TARGET, END).is_err());
    assert!(encode_add_session_key(ACCOUNT, KEY, TARGET, 1 << 48).is_err());
    assert!(encode_revoke_session_key(ACCOUNT, "").is_err());
}

#[test]
fn decodes_the_key_list() {
    let (key, target, other) = (bare(KEY), bare(TARGET), bare(IMPLEMENTATION));
    let answer = abi("", &["20", "2", &key, &target, "6b49d200", &other, &target, "1"]);
    let list = decode_session_keys(&answer).unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(
        list[0],
        SessionKeyEntry {
            key: KEY.into(),
            target: TARGET.into(),
            valid_until: END
        }
    );
    assert_eq!((list[1].key.as_str(), list[1].valid_until), (IMPLEMENTATION, 1));
    assert_eq!(decode_session_keys(&abi("", &["20", "0"])).unwrap(), vec![]);
}

#[test]
fn decodes_one_entry() {
    let answer = abi("", &[&bare(TARGET), "6b49d200", "1"]);
    assert_eq!(
        decode_session_key(&answer).unwrap(),
        SessionKeyState {
            target: TARGET.into(),
            valid_until: END,
            revoked: true
        }
    );
}

/// An account without the code answers nothing; that must not read as "no key".
#[test]
fn an_empty_or_wrong_answer_is_an_error() {
    assert!(decode_session_keys(&[]).is_err());
    assert!(decode_session_key(&[]).is_err());
    assert!(decode_session_key(&abi("", &[&bare(TARGET), "6b49d200"])).is_err());
}

const PRIVATE_KEY: [u8; 32] = [0x07; 32];

fn signer() -> Address {
    let key = k256::ecdsa::SigningKey::from_bytes((&PRIVATE_KEY).into()).unwrap();
    let point = key.verifying_key().to_encoded_point(false);
    Address::from_slice(&keccak256_hash(&point.as_bytes()[1..])[12..])
}

fn write_call(dest: &str, value: u64) -> String {
    let call = executeCall {
        dest: dest.parse().unwrap(),
        value: U256::from(value),
        data: vec![0xaa].into(),
    };
    format!("0x{}", hex::encode(call.abi_encode()))
}

fn batch_call(dests: &[&str], values: &[u64], datas: usize) -> String {
    let call = executeBatchCall {
        dest: dests.iter().map(|d| d.parse().unwrap()).collect(),
        values: values.iter().map(|v| U256::from(*v)).collect(),
        data: vec![vec![0xaa].into(); datas],
    };
    format!("0x{}", hex::encode(call.abi_encode()))
}

fn op(nonce: String, paymaster: Option<&str>) -> UserOperationV7 {
    UserOperationV7 {
        sender: ACCOUNT.into(),
        nonce,
        factory: None,
        factory_data: None,
        call_data: write_call(TARGET, 0),
        call_gas_limit: "0x1".into(),
        verification_gas_limit: "0x1".into(),
        pre_verification_gas: "0x1".into(),
        max_fee_per_gas: "0x1".into(),
        max_priority_fee_per_gas: "0x1".into(),
        paymaster: paymaster.map(Into::into),
        paymaster_verification_gas_limit: None,
        paymaster_post_op_gas_limit: None,
        paymaster_data: None,
        signature: "0x".into(),
    }
}

fn own_nonce(sequence: u64) -> String {
    format!("0x{}{sequence:016x}", hex::encode(signer()))
}

fn sign(op: &UserOperationV7) -> Result<Vec<u8>> {
    sign_session_userop(op, ENTRYPOINT_ADDRESS, 100, TARGET, &PRIVATE_KEY)
}

#[test]
fn signs_the_userop_hash_without_a_prefix() {
    use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};

    let op = op(own_nonce(3), Some(IMPLEMENTATION));
    let signature = sign(&op).unwrap();
    assert_eq!(signature.len(), 65);
    let recovered = VerifyingKey::recover_from_prehash(
        &hash_userop(&op, ENTRYPOINT_ADDRESS, 100).unwrap(),
        &Signature::from_slice(&signature[..64]).unwrap(),
        RecoveryId::from_byte(signature[64] - 27).unwrap(),
    )
    .unwrap();
    let point = recovered.to_encoded_point(false);
    assert_eq!(
        &keccak256_hash(&point.as_bytes()[1..])[12..],
        signer().as_slice()
    );
}

#[test]
fn signs_only_on_the_keys_own_counter() {
    let other = format!("0x{}{:016x}", "11".repeat(20), 0);
    for nonce in ["0x0".to_string(), "0x5".into(), other, "".into(), "zz".into()] {
        assert!(sign(&op(nonce.clone(), Some(IMPLEMENTATION))).is_err(), "{nonce}");
    }
}

#[test]
fn signs_only_with_a_paymaster() {
    let zero = format!("0x{}", "00".repeat(20));
    for paymaster in [None, Some(zero.as_str()), Some("0x12"), Some("")] {
        assert!(sign(&op(own_nonce(0), paymaster)).is_err(), "{paymaster:?}");
    }
}

fn with(change: impl FnOnce(&mut UserOperationV7)) -> Result<Vec<u8>> {
    let mut op = op(own_nonce(0), Some(IMPLEMENTATION));
    change(&mut op);
    sign(&op)
}

#[test]
fn signs_only_saves_to_the_data_contract() {
    assert!(with(|op| op.call_data = batch_call(&[TARGET, TARGET], &[0, 0], 2)).is_ok());
    let trailing = write_call(TARGET, 0) + "00";
    for call in [
        write_call(IMPLEMENTATION, 0),
        write_call(ACCOUNT, 0),
        write_call(TARGET, 1),
        batch_call(&[TARGET, IMPLEMENTATION], &[0, 0], 2),
        batch_call(&[TARGET], &[1], 1),
        batch_call(&[], &[], 0),
        batch_call(&[TARGET], &[], 1),
        batch_call(&[TARGET, TARGET], &[0, 0], 1),
        trailing,
        format!("0x{}", hex::encode(encode_revoke_session_key(ACCOUNT, KEY).unwrap())),
        "0x".into(),
        "0x1234".into(),
    ] {
        assert!(with(|op| op.call_data = call.clone()).is_err(), "{call}");
    }
    // A data contract that is the account itself would allow calls on it.
    let mut own = op(own_nonce(0), Some(IMPLEMENTATION));
    own.call_data = write_call(ACCOUNT, 0);
    assert!(sign_session_userop(&own, ENTRYPOINT_ADDRESS, 100, ACCOUNT, &PRIVATE_KEY).is_err());
}

#[test]
fn signs_only_plain_hex_fields() {
    let underscored = own_nonce(0).replacen("0x", "0x_", 1);
    let bare_nonce = own_nonce(0)[2..].to_string();
    for nonce in [underscored, bare_nonce] {
        assert!(with(|op| op.nonce = nonce.clone()).is_err(), "{nonce}");
    }
    assert!(with(|op| op.sender = "0x22".into()).is_err());
    assert!(with(|op| op.call_gas_limit = "zz".into()).is_err());
    assert!(with(|op| op.verification_gas_limit = "".into()).is_err());
    assert!(with(|op| op.pre_verification_gas = "0x".into()).is_err());
    assert!(with(|op| op.max_fee_per_gas = "0x+1".into()).is_err());
    assert!(with(|op| op.max_priority_fee_per_gas = format!("0x1{}", "0".repeat(32))).is_err());
    assert!(with(|op| op.paymaster_verification_gas_limit = Some("1".into())).is_err());
    assert!(with(|op| op.paymaster_post_op_gas_limit = Some("0xg".into())).is_err());
    assert!(with(|op| op.paymaster_data = Some("0x123".into())).is_err());
    assert!(with(|op| op.factory = Some("0x12".into())).is_err());
    assert!(with(|op| op.factory_data = Some("0x12".into())).is_err());
    assert!(with(|op| {
        op.factory = Some(KEY.into());
        op.factory_data = Some("nothex".into());
    })
    .is_err());
}

#[test]
fn a_key_is_valid_only_while_listed_for_our_contract() {
    let answer = |target: &str, end: &str, revoked: &str| abi("", &[&bare(target), end, revoked]);
    let valid = |answer: &[u8], now: u64| session_key_is_valid(answer, TARGET, now).unwrap();
    let good = answer(TARGET, "6b49d200", "0");
    assert!(valid(&good, END - 1));
    assert!(!valid(&good, END));
    assert!(!valid(&answer(TARGET, "6b49d200", "1"), 1));
    assert!(!valid(&answer(IMPLEMENTATION, "6b49d200", "0"), 1));
    let absent = abi("", &["0", "0", "0"]);
    assert!(!valid(&absent, 1));
    assert!(session_key_is_valid(&[], TARGET, 1).is_err());
    assert!(session_key_is_valid(&good, "0x12", 1).is_err());
}
