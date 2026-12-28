//! `bind_login` PyO3 bindings — owner-signed sign-in to the relay.
//!
//! Shared helpers (`bytes_to_array32`, `PyValueError`, `PyBytes`) come from the
//! parent via `use super::*;`. The challenge is passed as a camelCase JSON
//! string: `{ domain, chainId, smartAccount, nonce, expiry }`.

use super::*;
#[cfg(feature = "managed")]
use crate::login::{self, LoginChallenge};

#[cfg(feature = "managed")]
fn parse_challenge(challenge_json: &str) -> PyResult<LoginChallenge> {
    serde_json::from_str(challenge_json)
        .map_err(|e| PyValueError::new_err(format!("invalid login challenge JSON: {}", e)))
}

/// Canonical login message for a challenge. Mainly for debugging/parity.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "login_message")]
pub(crate) fn py_login_message(challenge_json: &str) -> PyResult<String> {
    parse_challenge(challenge_json)?
        .message()
        .map_err(|e| PyValueError::new_err(e.to_string()))
}

/// 32-byte login digest.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "login_digest")]
pub(crate) fn py_login_digest<'py>(
    py: Python<'py>,
    challenge_json: &str,
) -> PyResult<Bound<'py, PyBytes>> {
    let digest = parse_challenge(challenge_json)?
        .digest()
        .map_err(|e| PyValueError::new_err(e.to_string()))?;
    Ok(PyBytes::new(py, &digest))
}

/// Sign a login challenge with the owner private key (32 bytes), for the relay
/// at `relay_url` (the configured URL; a challenge whose `domain` is not its
/// host is refused). Returns a 65-byte `r + s + v` signature.
#[cfg(feature = "managed")]
#[pyfunction]
#[pyo3(name = "sign_login")]
pub(crate) fn py_sign_login<'py>(
    py: Python<'py>,
    challenge_json: &str,
    private_key: &[u8],
    relay_url: &str,
) -> PyResult<Bound<'py, PyBytes>> {
    let ch = parse_challenge(challenge_json)?;
    let pk = bytes_to_array32(private_key)?;
    let sig = login::sign_login(&ch, &pk, relay_url)
        .map_err(|e| PyValueError::new_err(e.to_string()))?;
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
