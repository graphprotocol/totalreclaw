//! Owner-signed relay login + step-up (totalreclaw-relay#66 / audit authKey finding).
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
//!   - **Domain separation:** each message starts with its own tag
//!     (`"totalreclaw-login-v1"` / `"totalreclaw-stepup-v1"`), so a login
//!     signature, a step-up signature, a UserOp hash and a session-key grant all
//!     sign distinct 32-byte digests — none can be replayed as another.
//!
//! This module ships two signers: [`LoginChallenge`] (the session login) and
//! [`StepUpChallenge`] (a fresh owner signature over `(action, target, nonce)`
//! for destructive ops, §3.5 — required for escrow DELETE; the full set of ops
//! that require step-up is a relay policy decision still open in §5).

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
    /// The canonical UTF-8 message that gets hashed and signed. Pinned by the
    /// golden-vector fixture: any change here is a wire-format break that every
    /// signer and the relay must adopt together.
    pub fn message(&self) -> String {
        format!(
            "{tag}\ndomain: {domain}\nchainId: {chain}\naccount: {account}\nnonce: {nonce}\nexpiry: {expiry}",
            tag = LOGIN_DOMAIN_TAG,
            domain = self.domain,
            chain = self.chain_id,
            account = self.smart_account.to_lowercase(),
            nonce = self.nonce.to_lowercase(),
            expiry = self.expiry,
        )
    }

    /// keccak256 of the canonical message — the 32-byte digest that is
    /// EIP-191-signed.
    pub fn digest(&self) -> [u8; 32] {
        keccak256_hash(self.message().as_bytes())
    }
}

/// Sign a login challenge with the owner private key. Returns a 65-byte
/// `r ‖ s ‖ v` signature (EIP-191 over the digest, via [`sign_userop`]).
pub fn sign_login(challenge: &LoginChallenge, private_key: &[u8; 32]) -> Result<Vec<u8>> {
    sign_userop(&challenge.digest(), private_key)
}

/// Recover the signer's EOA address (`0x…`, lowercase) from a login signature.
/// The relay recovers the signer this way, then checks it owns the Smart
/// Account via `SimpleAccountFactory.getAddress(signer, 0) == smart_account`.
pub fn recover_login_signer(challenge: &LoginChallenge, signature: &[u8]) -> Result<String> {
    recover_eip191_signer(&challenge.digest(), signature)
}

/// Recover the EOA address (`0x…`, lowercase) that EIP-191-signed `digest`.
/// Shared by the login and step-up recover paths.
fn recover_eip191_signer(digest: &[u8; 32], signature: &[u8]) -> Result<String> {
    use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};

    if signature.len() != 65 {
        return Err(Error::Crypto(format!(
            "signature must be 65 bytes, got {}",
            signature.len()
        )));
    }

    // EIP-191 prehash: keccak256("\x19Ethereum Signed Message:\n32" ‖ digest).
    let mut prefixed = Vec::with_capacity(60);
    prefixed.extend_from_slice(b"\x19Ethereum Signed Message:\n32");
    prefixed.extend_from_slice(digest);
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
/// (address compared case-insensitively).
pub fn verify_login(challenge: &LoginChallenge, signature: &[u8], expected_owner: &str) -> bool {
    match recover_login_signer(challenge, signature) {
        Ok(addr) => addr.eq_ignore_ascii_case(expected_owner),
        Err(_) => false,
    }
}

// ---------------------------------------------------------------------------
// Step-up: fresh owner signature for destructive ops (totalreclaw-relay#66 §3.5)
// ---------------------------------------------------------------------------

/// Domain tag for step-up signatures — distinct from the login tag so a login
/// signature can never be replayed as a step-up, nor the reverse.
pub const STEPUP_DOMAIN_TAG: &str = "totalreclaw-stepup-v1";

/// A relay-issued step-up challenge: a *fresh* owner signature authorizing one
/// destructive operation (§3.5 — `(action, target, nonce)`, bound here to the
/// environment + account + expiry as well). Required for `DELETE /v1/escrow/:id`;
/// the complete set of ops that require step-up is a relay policy decision still
/// open in §5.
///
/// Serializes as camelCase JSON (`{domain, chainId, smartAccount, action,
/// target, nonce, expiry}`).
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepUpChallenge {
    /// Relay domain — binds a step-up to one environment (staging vs prod).
    pub domain: String,
    /// EVM chain id.
    pub chain_id: u64,
    /// The caller's Smart Account address (`0x…`; lowercased in the message).
    pub smart_account: String,
    /// The destructive action, e.g. `escrow.delete`. Kept verbatim in the message.
    pub action: String,
    /// The action's target, e.g. the escrow record id. Kept verbatim.
    pub target: String,
    /// Relay-issued single-use nonce (`0x…`; lowercased in the message).
    pub nonce: String,
    /// Unix-seconds expiry after which the relay rejects the step-up.
    pub expiry: u64,
}

impl StepUpChallenge {
    /// Canonical UTF-8 message. `action`/`target` are kept verbatim (opaque to
    /// core); `account`/`nonce` are lowercased, mirroring the login message.
    pub fn message(&self) -> String {
        format!(
            "{tag}\ndomain: {domain}\nchainId: {chain}\naccount: {account}\naction: {action}\ntarget: {target}\nnonce: {nonce}\nexpiry: {expiry}",
            tag = STEPUP_DOMAIN_TAG,
            domain = self.domain,
            chain = self.chain_id,
            account = self.smart_account.to_lowercase(),
            action = self.action,
            target = self.target,
            nonce = self.nonce.to_lowercase(),
            expiry = self.expiry,
        )
    }

    /// keccak256 of the canonical message — the 32-byte digest that is
    /// EIP-191-signed.
    pub fn digest(&self) -> [u8; 32] {
        keccak256_hash(self.message().as_bytes())
    }
}

/// Sign a step-up challenge with the owner private key. Returns a 65-byte
/// `r ‖ s ‖ v` signature (EIP-191 over the digest, via [`sign_userop`]).
pub fn sign_step_up(challenge: &StepUpChallenge, private_key: &[u8; 32]) -> Result<Vec<u8>> {
    sign_userop(&challenge.digest(), private_key)
}

/// Recover the signer's EOA address (`0x…`, lowercase) from a step-up signature.
pub fn recover_step_up_signer(challenge: &StepUpChallenge, signature: &[u8]) -> Result<String> {
    recover_eip191_signer(&challenge.digest(), signature)
}

/// True iff `signature` was produced for `challenge` by `expected_owner`
/// (address compared case-insensitively).
pub fn verify_step_up(challenge: &StepUpChallenge, signature: &[u8], expected_owner: &str) -> bool {
    match recover_step_up_signer(challenge, signature) {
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
        let m = sample().message();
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
        ch.smart_account = "0xABCDEF1111111111111111111111111111111111".to_string();
        ch.nonce = "0xDEADBEEF".to_string();
        assert!(ch.message().contains("account: 0xabcdef1111111111111111111111111111111111"));
        assert!(ch.message().contains("nonce: 0xdeadbeef"));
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

    fn sample_stepup() -> StepUpChallenge {
        StepUpChallenge {
            domain: "api-staging.totalreclaw.xyz".to_string(),
            chain_id: 100,
            smart_account: "0x1111111111111111111111111111111111111111".to_string(),
            action: "escrow.delete".to_string(),
            target: "backup-7f3a".to_string(),
            nonce: "0xabc123".to_string(),
            expiry: 1_700_000_000,
        }
    }

    #[test]
    fn stepup_message_is_canonical_and_stable() {
        assert_eq!(
            sample_stepup().message(),
            "totalreclaw-stepup-v1\n\
             domain: api-staging.totalreclaw.xyz\n\
             chainId: 100\n\
             account: 0x1111111111111111111111111111111111111111\n\
             action: escrow.delete\n\
             target: backup-7f3a\n\
             nonce: 0xabc123\n\
             expiry: 1700000000"
        );
    }

    #[test]
    fn stepup_sign_recover_roundtrip() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample_stepup();
        let sig = sign_step_up(&ch, &w.private_key).unwrap();
        assert_eq!(sig.len(), 65);
        assert!(verify_step_up(&ch, &sig, &w.address));
    }

    #[test]
    fn stepup_tamper_breaks_verification() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample_stepup();
        let sig = sign_step_up(&ch, &w.private_key).unwrap();
        let mut other_target = ch.clone();
        other_target.target = "backup-ffff".to_string();
        assert!(!verify_step_up(&other_target, &sig, &w.address));
        let mut other_action = ch.clone();
        other_action.action = "escrow.read".to_string();
        assert!(!verify_step_up(&other_action, &sig, &w.address));
    }

    #[test]
    fn login_and_stepup_are_domain_separated() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        // A login signature must not verify as a step-up, nor the reverse —
        // the distinct domain tags guarantee distinct digests.
        let login_sig = sign_login(&sample(), &w.private_key).unwrap();
        assert!(!verify_step_up(&sample_stepup(), &login_sig, &w.address));
        let stepup_sig = sign_step_up(&sample_stepup(), &w.private_key).unwrap();
        assert!(!verify_login(&sample(), &stepup_sig, &w.address));
    }


    /// Cross-language golden vectors. The WASM (TS), PyO3 (Python), and relay
    /// verifiers assert against the same fixture, so all of them agree on the
    /// message, digest, and the deterministic signature byte-for-byte — for both
    /// the login and the step-up digests.
    #[test]
    fn golden_vectors_match() {
        let fx: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/login_vectors.json")).unwrap();

        let pk: [u8; 32] =
            hex::decode(fx["owner_private_key"].as_str().unwrap().trim_start_matches("0x"))
                .unwrap()
                .try_into()
                .unwrap();
        let owner = fx["owner_address"].as_str().unwrap();

        // --- login ---
        let login: LoginChallenge = serde_json::from_value(fx["login"]["challenge"].clone()).unwrap();
        assert_eq!(login.message(), fx["login"]["message"].as_str().unwrap(), "login message drift");
        assert_eq!(
            format!("0x{}", hex::encode(login.digest())),
            fx["login"]["digest"].as_str().unwrap(),
            "login digest drift"
        );
        let login_sig = sign_login(&login, &pk).unwrap();
        assert_eq!(
            format!("0x{}", hex::encode(&login_sig)),
            fx["login"]["signature"].as_str().unwrap(),
            "login signature drift"
        );
        let login_fx_sig =
            hex::decode(fx["login"]["signature"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        assert!(recover_login_signer(&login, &login_fx_sig)
            .unwrap()
            .eq_ignore_ascii_case(owner));

        // --- step-up ---
        let su: StepUpChallenge = serde_json::from_value(fx["stepup"]["challenge"].clone()).unwrap();
        assert_eq!(su.message(), fx["stepup"]["message"].as_str().unwrap(), "stepup message drift");
        assert_eq!(
            format!("0x{}", hex::encode(su.digest())),
            fx["stepup"]["digest"].as_str().unwrap(),
            "stepup digest drift"
        );
        let su_sig = sign_step_up(&su, &pk).unwrap();
        assert_eq!(
            format!("0x{}", hex::encode(&su_sig)),
            fx["stepup"]["signature"].as_str().unwrap(),
            "stepup signature drift"
        );
        let su_fx_sig =
            hex::decode(fx["stepup"]["signature"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        assert!(recover_step_up_signer(&su, &su_fx_sig)
            .unwrap()
            .eq_ignore_ascii_case(owner));
    }
}
