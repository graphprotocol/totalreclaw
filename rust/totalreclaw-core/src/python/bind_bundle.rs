//! `bind_bundle` PyO3 bindings for the `derived-bundle-v1` credential bundle
//! (Option E Phase 2). Shared imports + helpers (`to_pyerr`, `bytes_to_array32`)
//! come from the parent module via `use super::*;`. Registered in `super`'s
//! `#[pymodule]`.
//!
//! Deviation from the design doc's sketched signature: `derive_bundle_from_mnemonic`
//! takes `smart_account` as a **required** (not optional) parameter. Core has
//! no CREATE2 helper — the Smart Account address is derived today via an
//! `eth_call` RPC round-trip (network I/O, out of scope for this crate) — so
//! per the design doc's own explicit fallback, the caller must supply it.
//! See `bundle.rs`'s module doc for the full rationale.

use super::*;
use crate::bundle;

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

/// Derive a `derived-bundle-v1` bundle from a BIP-39 mnemonic.
///
/// Returns the canonical JSON string (keeping the FFI surface a string avoids
/// marshalling a nested struct through PyO3 and keeps one serialisation
/// implementation — `bundle::bundle_to_json`).
///
/// `smart_account` is the CREATE2 Smart Account address (`0x`-prefixed hex,
/// any casing — normalised to EIP-55 checksum casing in the output).
#[pyfunction]
#[pyo3(name = "derive_bundle_from_mnemonic")]
pub(crate) fn py_derive_bundle_from_mnemonic(
    mnemonic: &Bound<'_, PyString>,
    chain_id: u64,
    provisioned_by: &Bound<'_, PyString>,
    smart_account: &Bound<'_, PyString>,
) -> PyResult<String> {
    let derived = bundle::derive_bundle_from_mnemonic(
        phrase_str(mnemonic)?,
        chain_id,
        secret_str(provisioned_by, "invalid input: provisioned_by is not valid Unicode")?,
        secret_str(smart_account, "invalid input: smart_account is not valid Unicode")?,
    )
    .map_err(to_pyerr)?;
    bundle::bundle_to_json(&derived).map_err(to_pyerr)
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/// Parse and fully validate a `derived-bundle-v1` JSON string.
///
/// Returns a nested dict matching the bundle shape, with `bytes` for every
/// 32-byte key field (matching how `derive_keys_from_mnemonic` returns
/// `PyBytes`):
///
/// ```text
/// {
///   "vault": {"encryption_key": bytes, "dedup_key": bytes, "auth_key": bytes, "lsh_seed": bytes},
///   "signing": {"kind": str, "private_key": bytes, "address": str},
///   "account": {"smart_account": str, "chain_id": int},
///   "provisioned_at": str,
///   "provisioned_by": str,
/// }
/// ```
///
/// Raises `ValueError` on any violation of derived-bundle-v1.md §4.7 —
/// unknown `version`/`schema`, malformed hex, unknown `signing.kind` or member, or an
/// address/private-key mismatch.
#[pyfunction]
#[pyo3(name = "parse_bundle_v1")]
pub(crate) fn py_parse_bundle_v1(py: Python<'_>, json: &Bound<'_, PyString>) -> PyResult<PyObject> {
    let parsed = bundle::parse_bundle_v1(bundle_str(json)?).map_err(to_pyerr)?;

    let vault = PyDict::new(py);
    vault.set_item("encryption_key", PyBytes::new(py, &parsed.vault.encryption_key))?;
    vault.set_item("dedup_key", PyBytes::new(py, &parsed.vault.dedup_key))?;
    vault.set_item("auth_key", PyBytes::new(py, &parsed.vault.auth_key))?;
    vault.set_item("lsh_seed", PyBytes::new(py, &parsed.vault.lsh_seed))?;

    let signing = PyDict::new(py);
    signing.set_item("kind", parsed.signing.kind())?;
    signing.set_item("private_key", PyBytes::new(py, parsed.signing.private_key()))?;
    signing.set_item("address", parsed.signing.address())?;
    let account = PyDict::new(py);
    account.set_item("smart_account", &parsed.account.smart_account)?;
    account.set_item("chain_id", parsed.account.chain_id)?;

    let out = PyDict::new(py);
    out.set_item("vault", vault)?;
    out.set_item("signing", signing)?;
    out.set_item("account", account)?;
    out.set_item("provisioned_at", &parsed.provisioned_at)?;
    out.set_item("provisioned_by", &parsed.provisioned_by)?;

    Ok(out.into())
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/// Validate a `derived-bundle-v1` JSON string against every invariant in
/// derived-bundle-v1.md §4.7. Raises `ValueError` on any violation; returns
/// `None` on success.
///
/// `bundle::parse_bundle_v1` already runs `validate_bundle_v1` internally as
/// its last step, so this is a thin `PyResult<()>`-shaped wrapper over the
/// same parse+validate pipeline `parse_bundle_v1` above exposes as a dict.
#[pyfunction]
#[pyo3(name = "validate_bundle_v1")]
pub(crate) fn py_validate_bundle_v1(json: &Bound<'_, PyString>) -> PyResult<()> {
    bundle::parse_bundle_v1(bundle_str(json)?).map_err(to_pyerr)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Vault keys without a signing key (`vault-keys-v1`)
// ---------------------------------------------------------------------------

/// The `derived-bundle-v1` JSON of a host with its own session key, from the
/// `vault-keys-v1` JSON it received and its 32-byte private key. The bundle's
/// `signing.kind` is `session-key`.
///
/// Raises `ValueError` if the payload or the key is not valid.
#[pyfunction]
#[pyo3(name = "session_key_bundle")]
pub(crate) fn py_session_key_bundle(
    vault_keys_json: &Bound<'_, PyString>,
    private_key: &[u8],
) -> PyResult<String> {
    let keys = bundle::parse_vault_keys_v1(bundle_str(vault_keys_json)?).map_err(to_pyerr)?;
    let private_key = bytes_to_array32(private_key)?;
    let session = bundle::session_key_bundle(&keys, &private_key).map_err(to_pyerr)?;
    bundle::bundle_to_json(&session).map_err(to_pyerr)
}
