//! `bind_login` wasm-bindgen bindings — owner-signed relay login + step-up
//! (totalreclaw-relay#66).
//!
//! Shared helpers (`to_js_error`, `parse_key_hex`) come from the parent module
//! via `use super::*;`. Login takes a camelCase JSON `{ domain, chainId,
//! smartAccount, nonce, expiry }`; step-up adds `action` + `target`.

use super::*;
use crate::login::{self, LoginChallenge, StepUpChallenge};

#[cfg(feature = "managed")]
fn parse_challenge(challenge_json: &str) -> Result<LoginChallenge, JsError> {
    serde_json::from_str(challenge_json)
        .map_err(|e| JsError::new(&format!("invalid login challenge JSON: {}", e)))
}

#[cfg(feature = "managed")]
fn parse_stepup(challenge_json: &str) -> Result<StepUpChallenge, JsError> {
    serde_json::from_str(challenge_json)
        .map_err(|e| JsError::new(&format!("invalid step-up challenge JSON: {}", e)))
}

/// Canonical login message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "loginMessage")]
pub fn wasm_login_message(challenge_json: &str) -> Result<String, JsError> {
    Ok(parse_challenge(challenge_json)?.message())
}

/// 32-byte login digest as a hex string (no `0x`).
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "loginDigest")]
pub fn wasm_login_digest(challenge_json: &str) -> Result<String, JsError> {
    Ok(hex::encode(parse_challenge(challenge_json)?.digest()))
}

/// Sign a login challenge with the owner private key.
///
/// `private_key_hex`: 64-char hex (32 bytes), with or without `0x`.
/// Returns a 65-byte `r+s+v` signature as a hex string.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "signLogin")]
pub fn wasm_sign_login(challenge_json: &str, private_key_hex: &str) -> Result<String, JsError> {
    let ch = parse_challenge(challenge_json)?;
    let pk = parse_key_hex(private_key_hex.trim_start_matches("0x"), "private_key")?;
    let sig = login::sign_login(&ch, &pk).map_err(to_js_error)?;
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

/// Canonical step-up message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "stepUpMessage")]
pub fn wasm_step_up_message(challenge_json: &str) -> Result<String, JsError> {
    Ok(parse_stepup(challenge_json)?.message())
}

/// 32-byte step-up digest as a hex string (no `0x`).
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "stepUpDigest")]
pub fn wasm_step_up_digest(challenge_json: &str) -> Result<String, JsError> {
    Ok(hex::encode(parse_stepup(challenge_json)?.digest()))
}

/// Sign a step-up challenge (destructive-op authorization) with the owner key.
///
/// `private_key_hex`: 64-char hex (32 bytes), with or without `0x`.
/// Returns a 65-byte `r+s+v` signature as a hex string.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "signStepUp")]
pub fn wasm_sign_step_up(challenge_json: &str, private_key_hex: &str) -> Result<String, JsError> {
    let ch = parse_stepup(challenge_json)?;
    let pk = parse_key_hex(private_key_hex.trim_start_matches("0x"), "private_key")?;
    let sig = login::sign_step_up(&ch, &pk).map_err(to_js_error)?;
    Ok(hex::encode(sig))
}

/// Recover the signer's EOA address (`0x…`) from a step-up signature hex.
#[cfg(feature = "managed")]
#[wasm_bindgen(js_name = "recoverStepUpSigner")]
pub fn wasm_recover_step_up_signer(
    challenge_json: &str,
    signature_hex: &str,
) -> Result<String, JsError> {
    let ch = parse_stepup(challenge_json)?;
    let sig = hex::decode(signature_hex.trim_start_matches("0x"))
        .map_err(|e| JsError::new(&format!("invalid signature hex: {}", e)))?;
    login::recover_step_up_signer(&ch, &sig).map_err(to_js_error)
}
