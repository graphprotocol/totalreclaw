//! `bind_login` PyO3 bindings — owner-signed relay login + step-up
//! (totalreclaw-relay#66).
//!
//! Shared helpers (`bytes_to_array32`, `PyValueError`, `PyBytes`) come from the
//! parent via `use super::*;`. Login takes a camelCase JSON string `{ domain,
//! chainId, smartAccount, nonce, expiry }`; step-up adds `action` + `target`.

use super::*;
use crate::login::{self, LoginChallenge, StepUpChallenge};

#[cfg(feature = "managed")]
fn parse_challenge(challenge_json: &str) -> PyResult<LoginChallenge> {
    serde_json::from_str(challenge_json)
        .map_err(|e| PyValueError::new_err(format!("invalid login challenge JSON: {}", e)))
}

#[cfg(feature = "managed")]
fn parse_stepup(challenge_json: &str) -> PyResult<StepUpChallenge> {
    serde_json::from_str(challenge_json)
        .map_err(|e| PyValueError::new_err(format!("invalid step-up challenge JSON: {}", e)))
}

/// Canonical login message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "login_message")]
pub(crate) fn py_login_message(challenge_json: &str) -> PyResult<String> {
    Ok(parse_challenge(challenge_json)?.message())
}

/// 32-byte login digest.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "login_digest")]
pub(crate) fn py_login_digest<'py>(
    py: Python<'py>,
    challenge_json: &str,
) -> PyResult<Bound<'py, PyBytes>> {
    Ok(PyBytes::new(py, &parse_challenge(challenge_json)?.digest()))
}

/// Sign a login challenge with the owner private key (32 bytes).
/// Returns a 65-byte `r + s + v` signature.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "sign_login")]
pub(crate) fn py_sign_login<'py>(
    py: Python<'py>,
    challenge_json: &str,
    private_key: &[u8],
) -> PyResult<Bound<'py, PyBytes>> {
    let ch = parse_challenge(challenge_json)?;
    let pk = bytes_to_array32(private_key)?;
    let sig = login::sign_login(&ch, &pk).map_err(|e| PyValueError::new_err(e.to_string()))?;
    Ok(PyBytes::new(py, &sig))
}

/// Recover the signer's EOA address (`0x…`) from a login signature.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "recover_login_signer")]
pub(crate) fn py_recover_login_signer(challenge_json: &str, signature: &[u8]) -> PyResult<String> {
    let ch = parse_challenge(challenge_json)?;
    login::recover_login_signer(&ch, signature).map_err(|e| PyValueError::new_err(e.to_string()))
}

/// Canonical step-up message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "step_up_message")]
pub(crate) fn py_step_up_message(challenge_json: &str) -> PyResult<String> {
    Ok(parse_stepup(challenge_json)?.message())
}

/// 32-byte step-up digest.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "step_up_digest")]
pub(crate) fn py_step_up_digest<'py>(
    py: Python<'py>,
    challenge_json: &str,
) -> PyResult<Bound<'py, PyBytes>> {
    Ok(PyBytes::new(py, &parse_stepup(challenge_json)?.digest()))
}

/// Sign a step-up challenge (destructive-op authorization) with the owner
/// private key (32 bytes). Returns a 65-byte `r + s + v` signature.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "sign_step_up")]
pub(crate) fn py_sign_step_up<'py>(
    py: Python<'py>,
    challenge_json: &str,
    private_key: &[u8],
) -> PyResult<Bound<'py, PyBytes>> {
    let ch = parse_stepup(challenge_json)?;
    let pk = bytes_to_array32(private_key)?;
    let sig = login::sign_step_up(&ch, &pk).map_err(|e| PyValueError::new_err(e.to_string()))?;
    Ok(PyBytes::new(py, &sig))
}

/// Recover the signer's EOA address (`0x…`) from a step-up signature.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "recover_step_up_signer")]
pub(crate) fn py_recover_step_up_signer(challenge_json: &str, signature: &[u8]) -> PyResult<String> {
    let ch = parse_stepup(challenge_json)?;
    login::recover_step_up_signer(&ch, signature).map_err(|e| PyValueError::new_err(e.to_string()))
}
