//! `bind_login` wasm-bindgen bindings — owner-signed sign-in to the relay.
//!
//! Shared helpers (`to_js_error`, `parse_key_hex`) come from the parent module
//! via `use super::*;`. The JS surface takes the challenge as a camelCase JSON
//! object: `{ domain, chainId, smartAccount, nonce, expiry }`.

use super::*;
#[cfg(feature = "managed")]
use crate::login::{self, LoginChallenge};

#[cfg(feature = "managed")]
fn parse_challenge(challenge_json: &str) -> Result<LoginChallenge, JsError> {
    serde_json::from_str(challenge_json)
        .map_err(|e| JsError::new(&format!("invalid login challenge JSON: {}", e)))
}

/// Canonical login message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "loginMessage")]
pub fn wasm_login_message(challenge_json: &str) -> Result<String, JsError> {
    parse_challenge(challenge_json)?.message().map_err(to_js_error)
}

/// 32-byte login digest as a hex string (no `0x`).
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "loginDigest")]
pub fn wasm_login_digest(challenge_json: &str) -> Result<String, JsError> {
    let digest = parse_challenge(challenge_json)?.digest().map_err(to_js_error)?;
    Ok(hex::encode(digest))
}

/// Sign a login challenge with the owner private key.
///
/// `private_key_hex`: 64-char hex (32 bytes), with or without `0x`.
/// `relay_url`: the relay URL the client is configured with. A challenge whose
/// `domain` is not its host is refused.
/// Returns a 65-byte `r+s+v` signature as a hex string (no `0x`).
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "signLogin")]
pub fn wasm_sign_login(
    challenge_json: &str,
    private_key_hex: &str,
    relay_url: &str,
) -> Result<String, JsError> {
    let ch = parse_challenge(challenge_json)?;
    let pk = parse_key_hex(private_key_hex.trim_start_matches("0x"), "private_key")?;
    let sig = login::sign_login(&ch, &pk, relay_url).map_err(to_js_error)?;
    Ok(hex::encode(sig))
}

/// Recover the signer's EOA address (`0x…`) from a login signature hex.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "recoverLoginSigner")]
pub fn wasm_recover_login_signer(
    challenge_json: &str,
    signature_hex: &str,
) -> Result<String, JsError> {
    let ch = parse_challenge(challenge_json)?;
    let sig = hex::decode(signature_hex.trim_start_matches("0x"))
        .map_err(|e| JsError::new(&format!("invalid signature hex: {}", e)))?;
    login::recover_login_signer(&ch, &sig).map_err(to_js_error)
}
