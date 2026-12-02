//! Owner-signed relay login (totalreclaw-relay#66 / audit authKey finding).
//!
//! Managed-mode relay auth is moving off the static `authKey` bearer: a client
//! proves control of its owner key by signing a relay-issued challenge, and the
//! relay mints a short-lived, revocable session token. This module is the
//! shared, cross-language core — it defines the canonical login digest so the
//! clients that SIGN (via WASM / PyO3) and the relay that VERIFIES (via
//! `@noble/curves`) agree byte-for-byte. The golden-vector fixture
//! (`tests/fixtures/login_vectors.json`) locks that agreement.
//!
//! Decisions for totalreclaw-relay#66 (§5):
//!   - **Encoding:** EIP-191 over a keccak256 digest of a canonical UTF-8 message
//!     (reuses the SimpleAccount owner-signing path, [`crate::userop::sign_userop`]).
//!   - **Replay:** a relay-issued single-use `nonce` (plus `expiry`) carried in
//!     the message; the relay burns the nonce on login.
//!   - **Domain separation:** every message starts with `"totalreclaw-login-v1"`,
//!     so a login signature signs a different 32-byte digest than a UserOp hash
//!     or a session-key grant — it cannot be replayed across those contexts.
//!
//! **Field validation:** the message is line-delimited, so every field is
//! validated before it is encoded ([`LoginChallenge::validate`]). In particular
//! no field may contain a control character (a stray `\n` would let one field
//! impersonate another line), the `smartAccount` must be a 20-byte hex address,
//! and the `nonce` must be non-empty hex. `message`/`digest`/`sign_login`/
//! `recover_login_signer` all enforce this, so a malformed challenge can never
//! be encoded or signed — the caller does not have to pre-validate.

use crate::userop::{keccak256_hash, sign_userop};
use crate::{Error, Result};

/// Domain tag — the first line of every login message. Bumping the version
/// deliberately invalidates every previously-shaped signature.
pub const LOGIN_DOMAIN_TAG: &str = "totalreclaw-login-v1";

/// A relay-issued login challenge. The relay returns these fields; the client
/// signs the canonical [`LoginChallenge::message`] built from them.
///
/// Serializes as camelCase JSON (`{domain, chainId, smartAccount, nonce,
/// expiry}`) — the shape the WASM/PyO3 bindings and the relay exchange.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginChallenge {
    /// Relay domain (e.g. `api-staging.totalreclaw.xyz`) — binds a signature to
    /// one environment, so a staging signature can't be used against prod.
    pub domain: String,
    /// EVM chain id (Gnosis mainnet = 100).
    pub chain_id: u64,
    /// The caller's Smart Account address (`0x…`, any case; normalized to
    /// lowercase in the message).
    pub smart_account: String,
    /// Relay-issued single-use nonce (`0x…` hex); burned by the relay on login.
    pub nonce: String,
    /// Unix-seconds expiry after which the relay rejects the challenge.
    pub expiry: u64,
}

impl LoginChallenge {
    /// Reject a malformed challenge before it is encoded or signed. The relay
    /// must issue conforming challenges; this guarantees the line-delimited
    /// [`message`](Self::message) is unambiguous regardless of the caller.
    pub fn validate(&self) -> Result<()> {
        validate_domain(&self.domain)?;
        if self.chain_id == 0 {
            return Err(Error::Crypto("login challenge: chainId must be non-zero".into()));
        }
        validate_hex_address(&self.smart_account, "smartAccount")?;
        validate_hex_nonce(&self.nonce)?;
        if self.expiry == 0 {
            return Err(Error::Crypto("login challenge: expiry must be non-zero".into()));
        }
        Ok(())
    }

    /// The canonical UTF-8 message that gets hashed and signed. Validates first,
    /// so it never encodes a malformed challenge. Pinned by the golden-vector
    /// fixture: any change here is a wire-format break that every signer and the
    /// relay must adopt together.
    pub fn message(&self) -> Result<String> {
        self.validate()?;
        Ok(format!(
            "{tag}\ndomain: {domain}\nchainId: {chain}\naccount: {account}\nnonce: {nonce}\nexpiry: {expiry}",
            tag = LOGIN_DOMAIN_TAG,
            domain = self.domain,
            chain = self.chain_id,
            account = self.smart_account.to_lowercase(),
            nonce = self.nonce.to_lowercase(),
            expiry = self.expiry,
        ))
    }

    /// keccak256 of the canonical message — the 32-byte digest that is
    /// EIP-191-signed. Errors on a malformed challenge (via [`message`](Self::message)).
    pub fn digest(&self) -> Result<[u8; 32]> {
        Ok(keccak256_hash(self.message()?.as_bytes()))
    }
}

/// Validate a relay `domain`: non-empty, bounded, and free of control
/// characters (a `\n`/`\r` would break the line-delimited message).
fn validate_domain(domain: &str) -> Result<()> {
    if domain.is_empty() {
        return Err(Error::Crypto("login challenge: domain must not be empty".into()));
    }
    if domain.len() > 253 {
        return Err(Error::Crypto("login challenge: domain too long".into()));
    }
    if domain.chars().any(|c| c.is_control()) {
        return Err(Error::Crypto(
            "login challenge: domain contains a control character".into(),
        ));
    }
    Ok(())
}

/// Validate a `0x`-prefixed 20-byte hex address.
fn validate_hex_address(value: &str, field: &str) -> Result<()> {
    let body = value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"));
    match body {
        Some(h) if h.len() == 40 && h.bytes().all(|b| b.is_ascii_hexdigit()) => Ok(()),
        _ => Err(Error::Crypto(format!(
            "login challenge: {field} must be a 0x-prefixed 20-byte hex address"
        ))),
    }
}

/// Validate a `0x`-prefixed, non-empty hex nonce.
fn validate_hex_nonce(nonce: &str) -> Result<()> {
    let body = nonce
        .strip_prefix("0x")
        .or_else(|| nonce.strip_prefix("0X"));
    match body {
        Some(h) if !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit()) => Ok(()),
        _ => Err(Error::Crypto(
            "login challenge: nonce must be non-empty 0x-prefixed hex".into(),
        )),
    }
}

/// Sign a login challenge with the owner private key. Returns a 65-byte
/// `r ‖ s ‖ v` signature (EIP-191 over the digest, via [`sign_userop`]).
/// Errors on a malformed challenge.
pub fn sign_login(challenge: &LoginChallenge, private_key: &[u8; 32]) -> Result<Vec<u8>> {
    sign_userop(&challenge.digest()?, private_key)
}

/// Recover the signer's EOA address (`0x…`, lowercase) from a login signature.
/// The relay recovers the signer this way, then checks it owns the Smart
/// Account via `SimpleAccountFactory.getAddress(signer, 0) == smart_account`.
/// Errors on a malformed challenge or a bad signature.
pub fn recover_login_signer(challenge: &LoginChallenge, signature: &[u8]) -> Result<String> {
    use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};

    let digest = challenge.digest()?;

    if signature.len() != 65 {
        return Err(Error::Crypto(format!(
            "login signature must be 65 bytes, got {}",
            signature.len()
        )));
    }

    // EIP-191 prehash: keccak256("\x19Ethereum Signed Message:\n32" ‖ digest).
    let mut prefixed = Vec::with_capacity(60);
    prefixed.extend_from_slice(b"\x19Ethereum Signed Message:\n32");
    prefixed.extend_from_slice(&digest);
    let msg_hash = keccak256_hash(&prefixed);

    let sig = Signature::from_slice(&signature[..64])
        .map_err(|e| Error::Crypto(format!("bad signature bytes: {}", e)))?;
    let v = signature[64];
    let rec_id = RecoveryId::from_byte(v.wrapping_sub(27))
        .ok_or_else(|| Error::Crypto(format!("bad recovery id v={}", v)))?;

    let vk = VerifyingKey::recover_from_prehash(&msg_hash, &sig, rec_id)
        .map_err(|e| Error::Crypto(format!("ecrecover failed: {}", e)))?;

    let enc = vk.to_encoded_point(false);
    let pubkey_raw = &enc.as_bytes()[1..]; // drop the 0x04 uncompressed prefix
    let hash = keccak256_hash(pubkey_raw);
    Ok(format!("0x{}", hex::encode(&hash[12..])))
}

/// True iff `signature` was produced for `challenge` by `expected_owner`
/// (address compared case-insensitively). A malformed challenge is `false`.
pub fn verify_login(challenge: &LoginChallenge, signature: &[u8], expected_owner: &str) -> bool {
    match recover_login_signer(challenge, signature) {
        Ok(addr) => addr.eq_ignore_ascii_case(expected_owner),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wallet::derive_eoa;

    const TEST_MNEMONIC: &str =
        "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    fn sample() -> LoginChallenge {
        LoginChallenge {
            domain: "api-staging.totalreclaw.xyz".to_string(),
            chain_id: 100,
            smart_account: "0x1111111111111111111111111111111111111111".to_string(),
            nonce: "0xabc123".to_string(),
            expiry: 1_700_000_000,
        }
    }

    #[test]
    fn message_is_canonical_and_stable() {
        let m = sample().message().unwrap();
        assert_eq!(
            m,
            "totalreclaw-login-v1\n\
             domain: api-staging.totalreclaw.xyz\n\
             chainId: 100\n\
             account: 0x1111111111111111111111111111111111111111\n\
             nonce: 0xabc123\n\
             expiry: 1700000000"
        );
    }

    #[test]
    fn account_and_nonce_are_lowercased() {
        let mut ch = sample();
        ch.smart_account = "0xABCDEF0123456789ABCDEF0123456789ABCDEF01".to_string();
        ch.nonce = "0xDEADBEEF".to_string();
        let m = ch.message().unwrap();
        assert!(m.contains("account: 0xabcdef0123456789abcdef0123456789abcdef01"));
        assert!(m.contains("nonce: 0xdeadbeef"));
    }

    #[test]
    fn sign_recover_roundtrip() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample();
        let sig = sign_login(&ch, &w.private_key).unwrap();
        assert_eq!(sig.len(), 65);
        let recovered = recover_login_signer(&ch, &sig).unwrap();
        assert!(
            recovered.eq_ignore_ascii_case(&w.address),
            "recovered {recovered} != owner {}",
            w.address
        );
        assert!(verify_login(&ch, &sig, &w.address));
    }

    #[test]
    fn wrong_owner_is_rejected() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let sig = sign_login(&sample(), &w.private_key).unwrap();
        assert!(!verify_login(
            &sample(),
            &sig,
            "0x0000000000000000000000000000000000000000"
        ));
    }

    #[test]
    fn tampered_challenge_breaks_verification() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample();
        let sig = sign_login(&ch, &w.private_key).unwrap();
        // Any field change re-hashes the digest, so the same signature no longer
        // recovers to the owner — covers nonce reuse, cross-env, cross-account.
        let mut tampered = ch.clone();
        tampered.nonce = "0xffffffff".to_string();
        assert!(!verify_login(&tampered, &sig, &w.address));
        let mut other_env = ch.clone();
        other_env.domain = "api.totalreclaw.xyz".to_string();
        assert!(!verify_login(&other_env, &sig, &w.address));
    }

    #[test]
    fn bad_signature_length_errors() {
        assert!(recover_login_signer(&sample(), &[0u8; 64]).is_err());
    }

    #[test]
    fn malformed_fields_are_rejected() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();

        // A control char in a field (the finding-#1 delimiter class).
        let mut nl_domain = sample();
        nl_domain.domain = "api-staging.totalreclaw.xyz\nnonce: evil".to_string();
        assert!(nl_domain.message().is_err());
        assert!(nl_domain.digest().is_err());
        assert!(sign_login(&nl_domain, &w.private_key).is_err());

        // Empty nonce.
        let mut empty_nonce = sample();
        empty_nonce.nonce = String::new();
        assert!(sign_login(&empty_nonce, &w.private_key).is_err());
        let mut bare_prefix = sample();
        bare_prefix.nonce = "0x".to_string();
        assert!(bare_prefix.message().is_err());

        // Garbage / wrong-length Smart Account.
        let mut garbage_sa = sample();
        garbage_sa.smart_account = "garbage".to_string();
        assert!(garbage_sa.message().is_err());
        let mut short_sa = sample();
        short_sa.smart_account = "0x1234".to_string();
        assert!(short_sa.message().is_err());

        // Empty domain, zero chainId, zero expiry.
        let mut empty_domain = sample();
        empty_domain.domain = String::new();
        assert!(empty_domain.message().is_err());
        let mut zero_chain = sample();
        zero_chain.chain_id = 0;
        assert!(zero_chain.message().is_err());
        let mut zero_expiry = sample();
        zero_expiry.expiry = 0;
        assert!(zero_expiry.message().is_err());

        // And a malformed challenge never verifies, even with a 65-byte blob.
        assert!(!verify_login(&garbage_sa, &[0u8; 65], &w.address));
    }

    /// Cross-language golden vectors. The WASM (TS), PyO3 (Python), and relay
    /// verifiers assert against the same fixture, so all of them agree on the
    /// message, digest, and the deterministic signature byte-for-byte.
    #[test]
    fn golden_vectors_match() {
        let fx: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/login_vectors.json")).unwrap();

        let ch: LoginChallenge = serde_json::from_value(fx["challenge"].clone()).unwrap();

        assert_eq!(ch.message().unwrap(), fx["message"].as_str().unwrap(), "message drift");
        assert_eq!(
            format!("0x{}", hex::encode(ch.digest().unwrap())),
            fx["digest"].as_str().unwrap(),
            "digest drift"
        );

        // Signing with the fixture key reproduces the exact signature (RFC-6979).
        let pk: [u8; 32] = hex::decode(fx["owner_private_key"].as_str().unwrap().trim_start_matches("0x"))
            .unwrap()
            .try_into()
            .unwrap();
        let sig = sign_login(&ch, &pk).unwrap();
        assert_eq!(
            format!("0x{}", hex::encode(&sig)),
            fx["signature"].as_str().unwrap(),
            "signature drift"
        );

        // And the fixture signature recovers to the owner.
        let sig_bytes =
            hex::decode(fx["signature"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let recovered = recover_login_signer(&ch, &sig_bytes).unwrap();
        assert!(recovered.eq_ignore_ascii_case(fx["owner_address"].as_str().unwrap()));
    }
}
