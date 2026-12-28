//! Owner-signed sign-in to the managed relay.
//!
//! The relay issues a challenge; the client signs it with the owner key of its
//! Smart Account and gets a short-lived session token. This module defines the
//! signed message once, for the clients that sign (WASM / PyO3) and the relay
//! that verifies. `tests/fixtures/login_vectors.json` pins it.
//!
//! **What is signed.** EIP-191 personal-sign over `keccak256(message)`, where
//! `message` is these six lines, joined by `\n`:
//!
//! ```text
//! totalreclaw-login-v1
//! domain: <relay host>
//! chainId: <decimal>
//! account: <Smart Account, lower case>
//! nonce: <0x hex, lower case>
//! expiry: <unix seconds>
//! ```
//!
//! **Only for the configured relay.** [`sign_login`] takes the URL of the relay
//! the client is configured to use and refuses a challenge whose `domain` is
//! not the host of that URL.
//!
//! **One meaning per message.** Every field is validated before it is encoded
//! ([`LoginChallenge::validate`]): no field can hold a line break or a space.
//!
//! **Apart from other signatures.** The owner key signs a UserOp hash in the
//! same form, EIP-191 over 32 bytes, so the form keeps nothing apart. The bytes
//! do: the sign-in digest is the keccak256 of a text that starts with the tag
//! above, a UserOp hash is the keccak256 of ABI words, and one value for both
//! would need a keccak256 collision. A session-key signature and a session-key
//! grant carry no EIP-191 prefix. So a client computes these digests itself and
//! never signs 32 bytes that a server names. The relay check in [`sign_login`]
//! guards its caller, not the key: `sign_userop` over the same digest gives the
//! same signature.

use crate::userop::{keccak256_hash, sign_userop};
use crate::{Error, Result};

/// Domain tag — the first line of every login message. Bumping the version
/// deliberately invalidates every previously-shaped signature.
pub const LOGIN_DOMAIN_TAG: &str = "totalreclaw-login-v1";

/// A relay-issued login challenge. The relay returns these fields; the client
/// signs the canonical [`LoginChallenge::message`] built from them.
///
/// Serializes as camelCase JSON (`{domain, chainId, smartAccount, nonce,
/// expiry}`), the shape the WASM/PyO3 bindings take. A field outside these five
/// is refused: it would not be covered by the signature.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoginChallenge {
    /// Relay host (e.g. `api-staging.totalreclaw.xyz`, with `:port` if it is
    /// not the default): a signature for one relay is not valid at another.
    pub domain: String,
    /// EVM chain id (Gnosis mainnet = 100).
    pub chain_id: u64,
    /// The caller's Smart Account address (`0x…`, any case; normalized to
    /// lowercase in the message). The caller passes its OWN account, never one
    /// that the relay names: signing does not tie it to the key.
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

/// The characters of a `host[:port]`: ASCII letters and digits, `.`, `-`, `_`,
/// and `:` `[` `]` for ports and IPv6 addresses.
fn is_host_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '[' | ']')
}

/// Validate a relay `domain`: non-empty, bounded, and only host characters.
fn validate_domain(domain: &str) -> Result<()> {
    if domain.is_empty() {
        return Err(Error::Crypto("login challenge: domain must not be empty".into()));
    }
    if domain.len() > 253 {
        return Err(Error::Crypto("login challenge: domain too long".into()));
    }
    if !domain.chars().all(is_host_char) {
        return Err(Error::Crypto(
            "login challenge: domain is not a host name".into(),
        ));
    }
    Ok(())
}

/// `host[:port]` of a relay URL (`http` or `https`), lower case, without the
/// scheme's default port. A URL with user information, or anything else that is
/// not a plain host, is refused. The error holds no part of the URL.
fn relay_host(relay_url: &str) -> Result<String> {
    let refuse = || Error::Crypto("login: the relay URL must be http(s)://host[:port]".into());
    let (scheme, rest) = relay_url.trim().split_once("://").ok_or_else(refuse)?;
    let default_port = match scheme.to_ascii_lowercase().as_str() {
        "https" => ":443",
        "http" => ":80",
        _ => return Err(refuse()),
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || !authority.chars().all(is_host_char) {
        return Err(refuse());
    }
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    Ok(authority.to_ascii_lowercase())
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

/// Sign a login challenge with the owner private key, for the relay at
/// `relay_url` (the URL the client is configured with, not one from the relay's
/// answer). Returns a 65-byte `r ‖ s ‖ v` signature (`v` = 27 or 28, low `s`;
/// EIP-191 over the digest, via [`sign_userop`]).
///
/// Errors on a malformed challenge, and when `challenge.domain` is not the host
/// of `relay_url`.
pub fn sign_login(
    challenge: &LoginChallenge,
    private_key: &[u8; 32],
    relay_url: &str,
) -> Result<Vec<u8>> {
    let digest = challenge.digest()?;
    if !challenge.domain.eq_ignore_ascii_case(&relay_host(relay_url)?) {
        return Err(Error::Crypto(
            "login challenge: domain is not the host of the configured relay".into(),
        ));
    }
    sign_userop(&digest, private_key)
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
    // One signature per message: `v` is 27 or 28 and `s` is in the lower half,
    // as the account contract requires.
    let v = signature[64];
    if v != 27 && v != 28 {
        return Err(Error::Crypto(format!("bad recovery id v={}", v)));
    }
    let rec_id = RecoveryId::from_byte(v - 27)
        .ok_or_else(|| Error::Crypto(format!("bad recovery id v={}", v)))?;
    if sig.normalize_s().is_some() {
        return Err(Error::Crypto("login signature: s is not in the lower half".into()));
    }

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

    const RELAY: &str = "https://relay.example.org";

    fn sample() -> LoginChallenge {
        LoginChallenge {
            domain: "relay.example.org".to_string(),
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
             domain: relay.example.org\n\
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
        let sig = sign_login(&ch, &w.private_key, RELAY).unwrap();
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
        let sig = sign_login(&sample(), &w.private_key, RELAY).unwrap();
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
        let sig = sign_login(&ch, &w.private_key, RELAY).unwrap();
        // Every field is covered: after a change to any one of the five the
        // signature no longer recovers to the owner.
        let changes: [fn(&mut LoginChallenge); 5] = [
            |c| c.domain = "other.example.org".to_string(),
            |c| c.chain_id = 10,
            |c| c.smart_account = "0x2222222222222222222222222222222222222222".to_string(),
            |c| c.nonce = "0xffffffff".to_string(),
            |c| c.expiry += 1,
        ];
        for change in changes {
            let mut changed = ch.clone();
            change(&mut changed);
            assert!(!verify_login(&changed, &sig, &w.address), "{changed:?}");
        }
    }

    #[test]
    fn signs_only_for_the_configured_relay() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample();
        for url in [
            RELAY,
            "https://Relay.EXAMPLE.org/",
            "https://relay.example.org:443/v1",
            "https://RELAY.example.org:443",
            "http://relay.example.org",
            " https://relay.example.org\n",
        ] {
            assert!(sign_login(&ch, &w.private_key, url).is_ok(), "{url}");
        }
        for url in [
            "https://other.example.org",
            "https://relay.example.org.example.org",
            "https://relay.example.org@example.org",
            "https://example.org@relay.example.org",
            "https://example.org/relay.example.org",
            "https://relay.example.org:8443",
            "https://relay.example.org:80",
            "https://relay.example.org.",
            "https://relay.example.org\\@example.org",
            "https://example.org\\@relay.example.org",
            "https:\\\\relay.example.org",
            "relay.example.org",
            "ftp://relay.example.org",
            "https://",
            "",
        ] {
            assert!(sign_login(&ch, &w.private_key, url).is_err(), "{url}");
        }

        let mut local = sample();
        local.domain = "127.0.0.1:8080".to_string();
        assert!(sign_login(&local, &w.private_key, "http://127.0.0.1:8080").is_ok());
        assert!(sign_login(&local, &w.private_key, "http://127.0.0.1:8081").is_err());

        let mut v6 = sample();
        v6.domain = "[::1]".to_string();
        assert!(sign_login(&v6, &w.private_key, "http://[::1]:80").is_ok());
        assert!(sign_login(&v6, &w.private_key, "https://[::1]").is_ok());
        assert!(sign_login(&v6, &w.private_key, "http://[::1]:8080").is_err());
        v6.domain = "[::1]:8080".to_string();
        assert!(sign_login(&v6, &w.private_key, "http://[::1]:8080").is_ok());
        assert!(sign_login(&v6, &w.private_key, "http://[::1]").is_err());

        let mut upper = sample();
        upper.domain = "Relay.EXAMPLE.org".to_string();
        assert!(sign_login(&upper, &w.private_key, RELAY).is_ok());
    }

    #[test]
    fn a_field_outside_the_five_is_refused() {
        let mut v = serde_json::to_value(sample()).unwrap();
        v["scope"] = serde_json::json!("all");
        assert!(serde_json::from_value::<LoginChallenge>(v).is_err());
        assert!(serde_json::from_str::<LoginChallenge>(
            r#"{"domain":"a","domain":"b","chainId":1,"smartAccount":"x","nonce":"y","expiry":1}"#
        )
        .is_err());
    }

    #[test]
    fn only_one_form_of_a_signature_is_accepted() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();
        let ch = sample();
        let sig = sign_login(&ch, &w.private_key, RELAY).unwrap();
        assert!(sig[64] == 27 || sig[64] == 28);

        for v in [0u8, 1, 26, 29, 30, 255] {
            let mut other = sig.clone();
            other[64] = v;
            assert!(recover_login_signer(&ch, &other).is_err(), "v={v}");
        }

        // The mirrored form (n - s, other v) of the same signature.
        let parsed = k256::ecdsa::Signature::from_slice(&sig[..64]).unwrap();
        assert!(parsed.normalize_s().is_none(), "signing gives a low s");
        let (r, s) = parsed.split_scalars();
        let high = k256::ecdsa::Signature::from_scalars(r.to_bytes(), (-*s).to_bytes()).unwrap();
        let mut other = high.to_bytes().to_vec();
        other.push(if sig[64] == 27 { 28 } else { 27 });
        let err = recover_login_signer(&ch, &other).unwrap_err().to_string();
        assert!(err.contains("lower half"), "{err}");
    }

    #[test]
    fn bad_signature_length_errors() {
        assert!(recover_login_signer(&sample(), &[0u8; 64]).is_err());
    }

    #[test]
    fn malformed_fields_are_rejected() {
        let w = derive_eoa(TEST_MNEMONIC).unwrap();

        // A line break in a field.
        let mut nl_domain = sample();
        nl_domain.domain = "relay.example.org\nnonce: evil".to_string();
        assert!(nl_domain.message().is_err());
        assert!(nl_domain.digest().is_err());
        assert!(sign_login(&nl_domain, &w.private_key, RELAY).is_err());

        // Spaces, and line breaks that are not control characters.
        for domain in ["a b", "a\u{2028}b", "a/b", "a@b"] {
            let mut other = sample();
            other.domain = domain.to_string();
            assert!(other.message().is_err(), "{domain:?}");
        }

        // Empty nonce.
        let mut empty_nonce = sample();
        empty_nonce.nonce = String::new();
        assert!(sign_login(&empty_nonce, &w.private_key, RELAY).is_err());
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
        let relay = format!("https://{}", ch.domain);
        let sig = sign_login(&ch, &pk, &relay).unwrap();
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
