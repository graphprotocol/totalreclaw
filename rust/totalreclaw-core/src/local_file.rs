//! Sealed local state files (graphprotocol/totalreclaw#945).
//!
//! The one format for the files a client keeps next to the vault: the forget
//! ledger, the pending-store queue and the pending-extraction queue. Each file
//! role has its own subkey, and every file is bound to its role, its owner and
//! its format version, so one file cannot be read in place of another.
//!
//! ```text
//! file = 0x89 "TRL" || 0x01 || nonce(24) || ciphertext || tag(16)
//! key  = HKDF-SHA256(ikm = encryptionKey, salt = empty,
//!                    info = "totalreclaw-local-file-v1:" + role, 32 bytes)
//! aad  = "totalreclaw-local-file-v1" 0x00 role 0x00 owner 0x00 version
//! AEAD = XChaCha20-Poly1305
//! ```
//!
//! `owner` is the vault's **EOA** address (0x, 42 characters) for every role,
//! never the Smart Account address. It is lowercased here.
//!
//! A client that finds the header of a version it does not know
//! ([`local_file_version`] returns a number other than 1) must not touch the
//! file: a newer release wrote it. A file that does not open is never the same
//! as an empty file; keep it.
//!
//! What this does not do: it does not stop a process that holds the vault key,
//! and it does not detect an older copy of the same file being put back.
//!
//! Parity fixture: `tests/parity/fixtures/local-file-v1.json`, written by the
//! independent generator `generate-local-file-v1.py`.

use chacha20poly1305::{
    aead::{Aead, KeyInit, Payload},
    Key, XChaCha20Poly1305, XNonce,
};
use hkdf::Hkdf;
use rand::{rngs::OsRng, RngCore};
use sha2::Sha256;

use crate::{Error, Result};

/// 0x89 can start neither base64, JSON nor UTF-8 text, so no older local file
/// is taken for a sealed one.
const MAGIC: &[u8; 4] = b"\x89TRL";
const VERSION: u8 = 1;
const DOMAIN: &str = "totalreclaw-local-file-v1";
const NONCE_LENGTH: usize = 24;
const TAG_LENGTH: usize = 16;
const HEADER_LENGTH: usize = MAGIC.len() + 1 + NONCE_LENGTH;

/// Which local file a sealed blob is. The wire string goes into the key
/// derivation and the associated data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum LocalFileRole {
    /// The forget ledger.
    ForgetLedger,
    /// Writes waiting to be stored.
    PendingStore,
    /// Conversation turns waiting for extraction.
    PendingExtract,
}

impl LocalFileRole {
    /// Stable wire string.
    pub fn as_str(self) -> &'static str {
        match self {
            LocalFileRole::ForgetLedger => "forget-ledger",
            LocalFileRole::PendingStore => "pending-store",
            LocalFileRole::PendingExtract => "pending-extract",
        }
    }

    /// Parse the wire string. Exact match only.
    pub fn from_wire(role: &str) -> Result<Self> {
        match role {
            "forget-ledger" => Ok(LocalFileRole::ForgetLedger),
            "pending-store" => Ok(LocalFileRole::PendingStore),
            "pending-extract" => Ok(LocalFileRole::PendingExtract),
            _ => Err(Error::InvalidInput("unknown local file role".into())),
        }
    }
}

fn normalize_owner(owner: &str) -> Result<String> {
    let lower = owner.to_ascii_lowercase();
    let valid = lower.len() == 42
        && lower.starts_with("0x")
        && lower.as_bytes()[2..].iter().all(u8::is_ascii_hexdigit);
    if valid {
        Ok(lower)
    } else {
        Err(Error::InvalidInput(
            "owner must be a 0x address of 42 characters".into(),
        ))
    }
}

fn cipher(encryption_key: &[u8; 32], role: LocalFileRole) -> Result<XChaCha20Poly1305> {
    let info = format!("{}:{}", DOMAIN, role.as_str());
    let mut subkey = [0u8; 32];
    Hkdf::<Sha256>::new(Some(&[]), encryption_key)
        .expand(info.as_bytes(), &mut subkey)
        .map_err(|_| Error::Crypto("local file key derivation failed".into()))?;
    Ok(XChaCha20Poly1305::new(Key::from_slice(&subkey)))
}

fn associated_data(role: LocalFileRole, owner: &str) -> Vec<u8> {
    let mut aad = Vec::new();
    for part in [DOMAIN, role.as_str(), owner] {
        aad.extend_from_slice(part.as_bytes());
        aad.push(0);
    }
    aad.push(VERSION);
    aad
}

/// Seal `plaintext` as a local file of `role` for `owner`, with a random nonce.
///
/// Fails on an invalid `owner`, a plaintext too large for the cipher, or when
/// the operating system gives no random bytes.
pub fn seal_local_file(
    encryption_key: &[u8; 32],
    role: LocalFileRole,
    owner: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    normalize_owner(owner)?;
    let mut nonce = [0u8; NONCE_LENGTH];
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| Error::Crypto("local file nonce generation failed".into()))?;
    seal_with_nonce(encryption_key, role, owner, plaintext, &nonce)
}

/// Deterministic sealing for the parity fixture. Never exported to bindings:
/// a repeated nonce breaks the cipher.
fn seal_with_nonce(
    encryption_key: &[u8; 32],
    role: LocalFileRole,
    owner: &str,
    plaintext: &[u8],
    nonce: &[u8; NONCE_LENGTH],
) -> Result<Vec<u8>> {
    let owner = normalize_owner(owner)?;
    let body = cipher(encryption_key, role)?
        .encrypt(
            XNonce::from_slice(nonce),
            Payload { msg: plaintext, aad: &associated_data(role, &owner) },
        )
        .map_err(|_| Error::Crypto("local file encryption failed".into()))?;
    let mut file = Vec::with_capacity(HEADER_LENGTH + body.len());
    file.extend_from_slice(MAGIC);
    file.push(VERSION);
    file.extend_from_slice(nonce);
    file.extend_from_slice(&body);
    Ok(file)
}

/// The format version in the header of a sealed local file, or `None` when
/// `data` has no sealed-file header. A header check only: it does not say the
/// file opens. **A header with a version the caller does not know means: do
/// not touch the file.**
pub fn local_file_version(data: &[u8]) -> Option<u8> {
    data.strip_prefix(MAGIC.as_slice())?.first().copied()
}

/// Open a sealed local file. Fails on the wrong key, role, owner or version,
/// and on any changed, missing or added byte. Errors carry no file content,
/// key or owner.
pub fn open_local_file(
    encryption_key: &[u8; 32],
    role: LocalFileRole,
    owner: &str,
    data: &[u8],
) -> Result<Vec<u8>> {
    let owner = normalize_owner(owner)?;
    if local_file_version(data) != Some(VERSION) || data.len() < HEADER_LENGTH + TAG_LENGTH {
        return Err(Error::Crypto("not a sealed local file of a known version".into()));
    }
    cipher(encryption_key, role)?
        .decrypt(
            XNonce::from_slice(&data[MAGIC.len() + 1..HEADER_LENGTH]),
            Payload { msg: &data[HEADER_LENGTH..], aad: &associated_data(role, &owner) },
        )
        .map_err(|_| Error::Crypto("local file did not open".into()))
}

// ---------------------------------------------------------------------------
// WASM bindings
// ---------------------------------------------------------------------------

#[cfg(feature = "wasm")]
mod wasm_bindings {
    use super::LocalFileRole;
    use wasm_bindgen::prelude::*;

    fn key(encryption_key_hex: &str) -> Result<[u8; 32], JsError> {
        hex::decode(encryption_key_hex)
            .ok()
            .and_then(|b| <[u8; 32]>::try_from(b).ok())
            .ok_or_else(|| JsError::new("encryption key must be 64 hex characters"))
    }

    fn js(e: crate::Error) -> JsError {
        JsError::new(&e.to_string())
    }

    /// The bytes of a `Uint8Array`. Anything else is refused: the default
    /// conversion turns a string into zero bytes without an error.
    fn bytes(value: &JsValue) -> Result<Vec<u8>, JsError> {
        value
            .dyn_ref::<js_sys::Uint8Array>()
            .map(js_sys::Uint8Array::to_vec)
            .ok_or_else(|| JsError::new("expected a Uint8Array"))
    }

    /// Seal a local state file. `role`: `forget-ledger`, `pending-store` or
    /// `pending-extract`. `owner`: the vault's EOA address, for every role.
    /// `plaintext` must be a `Uint8Array`, not a string.
    #[wasm_bindgen(js_name = "sealLocalFile")]
    pub fn wasm_seal_local_file(
        encryption_key_hex: &str,
        role: &str,
        owner: &str,
        #[wasm_bindgen(unchecked_param_type = "Uint8Array")] plaintext: &JsValue,
    ) -> Result<Vec<u8>, JsError> {
        let role = LocalFileRole::from_wire(role).map_err(js)?;
        super::seal_local_file(&key(encryption_key_hex)?, role, owner, &bytes(plaintext)?)
            .map_err(js)
    }

    /// Open a local state file sealed by `sealLocalFile`.
    #[wasm_bindgen(js_name = "openLocalFile")]
    pub fn wasm_open_local_file(
        encryption_key_hex: &str,
        role: &str,
        owner: &str,
        #[wasm_bindgen(unchecked_param_type = "Uint8Array")] data: &JsValue,
    ) -> Result<Vec<u8>, JsError> {
        let role = LocalFileRole::from_wire(role).map_err(js)?;
        super::open_local_file(&key(encryption_key_hex)?, role, owner, &bytes(data)?).map_err(js)
    }

    /// The version in a sealed file's header, or `undefined` when there is no
    /// header. A version you do not know means: do not touch the file.
    #[wasm_bindgen(js_name = "localFileVersion")]
    pub fn wasm_local_file_version(
        #[wasm_bindgen(unchecked_param_type = "Uint8Array")] data: &JsValue,
    ) -> Result<Option<u8>, JsError> {
        // Only the header is copied, however large the file is.
        let data = data
            .dyn_ref::<js_sys::Uint8Array>()
            .ok_or_else(|| JsError::new("expected a Uint8Array"))?;
        let header = data.subarray(0, data.length().min(super::MAGIC.len() as u32 + 1));
        Ok(super::local_file_version(&header.to_vec()))
    }
}

// ---------------------------------------------------------------------------
// PyO3 bindings
// ---------------------------------------------------------------------------

#[cfg(feature = "python")]
mod python_bindings {
    use super::LocalFileRole;
    use pyo3::exceptions::PyValueError;
    use pyo3::prelude::*;
    use pyo3::types::{PyBytes, PyString};

    use crate::python::secret_str;

    fn key(encryption_key: &[u8]) -> PyResult<[u8; 32]> {
        encryption_key
            .try_into()
            .map_err(|_| PyValueError::new_err("encryption key must be 32 bytes"))
    }

    fn py_err(e: crate::Error) -> PyErr {
        PyValueError::new_err(e.to_string())
    }

    fn role_and_owner<'a>(
        role: &'a Bound<'_, PyString>,
        owner: &'a Bound<'_, PyString>,
    ) -> PyResult<(LocalFileRole, &'a str)> {
        let role = secret_str(role, "invalid input: the role is not valid Unicode")?;
        let owner = secret_str(owner, "invalid input: the owner is not valid Unicode")?;
        Ok((LocalFileRole::from_wire(role).map_err(py_err)?, owner))
    }

    /// Seal a local state file. `role`: `forget-ledger`, `pending-store` or
    /// `pending-extract`. `owner`: the vault's EOA address, for every role.
    #[pyfunction]
    #[pyo3(name = "seal_local_file")]
    fn py_seal_local_file<'py>(
        py: Python<'py>,
        encryption_key: &[u8],
        role: &Bound<'_, PyString>,
        owner: &Bound<'_, PyString>,
        plaintext: &[u8],
    ) -> PyResult<Bound<'py, PyBytes>> {
        let (role, owner) = role_and_owner(role, owner)?;
        let file = super::seal_local_file(&key(encryption_key)?, role, owner, plaintext)
            .map_err(py_err)?;
        Ok(PyBytes::new(py, &file))
    }

    /// Open a local state file sealed by `seal_local_file`.
    #[pyfunction]
    #[pyo3(name = "open_local_file")]
    fn py_open_local_file<'py>(
        py: Python<'py>,
        encryption_key: &[u8],
        role: &Bound<'_, PyString>,
        owner: &Bound<'_, PyString>,
        data: &[u8],
    ) -> PyResult<Bound<'py, PyBytes>> {
        let (role, owner) = role_and_owner(role, owner)?;
        let plaintext = super::open_local_file(&key(encryption_key)?, role, owner, data)
            .map_err(py_err)?;
        Ok(PyBytes::new(py, &plaintext))
    }

    /// The version in a sealed file's header, or `None` when there is no
    /// header. A version you do not know means: do not touch the file.
    #[pyfunction]
    #[pyo3(name = "local_file_version")]
    fn py_local_file_version(data: &[u8]) -> Option<u8> {
        super::local_file_version(data)
    }

    pub fn register_python_functions(m: &Bound<'_, PyModule>) -> PyResult<()> {
        m.add_function(wrap_pyfunction!(py_seal_local_file, m)?)?;
        m.add_function(wrap_pyfunction!(py_open_local_file, m)?)?;
        m.add_function(wrap_pyfunction!(py_local_file_version, m)?)?;
        Ok(())
    }
}

#[cfg(feature = "python")]
pub use python_bindings::register_python_functions;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: [u8; 32] = [7u8; 32];
    const OWNER: &str = "0x00000000000000000000000000000000000000aa";
    const ROLES: [LocalFileRole; 3] = [
        LocalFileRole::ForgetLedger,
        LocalFileRole::PendingStore,
        LocalFileRole::PendingExtract,
    ];

    #[derive(serde::Deserialize)]
    struct Fixture {
        version: u8,
        encryption_key_hex: String,
        subkeys_hex: std::collections::BTreeMap<String, String>,
        cases: Vec<Case>,
        invalid_owners: Vec<String>,
        invalid_roles: Vec<String>,
    }

    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        role: String,
        owner: String,
        nonce_hex: String,
        plaintext_hex: String,
        file_hex: String,
    }

    fn fixture() -> Fixture {
        serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/local-file-v1.json"
        ))
        .expect("local-file-v1.json parses")
    }

    #[test]
    fn matches_parity_fixture() {
        let fx = fixture();
        assert_eq!(fx.version, VERSION);
        assert_eq!(fx.subkeys_hex.len(), ROLES.len());
        assert!(!fx.cases.is_empty());
        let key: [u8; 32] = hex::decode(&fx.encryption_key_hex).unwrap().try_into().unwrap();
        for c in &fx.cases {
            let role = LocalFileRole::from_wire(&c.role).unwrap();
            assert_eq!(role.as_str(), c.role);
            let nonce: [u8; NONCE_LENGTH] =
                hex::decode(&c.nonce_hex).unwrap().try_into().unwrap();
            let plaintext = hex::decode(&c.plaintext_hex).unwrap();
            let file = seal_with_nonce(&key, role, &c.owner, &plaintext, &nonce).unwrap();
            assert_eq!(hex::encode(&file), c.file_hex, "{}", c.name);
            assert_eq!(
                open_local_file(&key, role, &c.owner, &file).unwrap(),
                plaintext,
                "{}",
                c.name
            );
        }
    }

    #[test]
    fn rejects_fixture_invalid_owners_and_roles() {
        let fx = fixture();
        let good = seal_local_file(&KEY, LocalFileRole::ForgetLedger, OWNER, b"x").unwrap();
        for owner in &fx.invalid_owners {
            assert!(seal_local_file(&KEY, LocalFileRole::ForgetLedger, owner, b"x").is_err());
            assert!(open_local_file(&KEY, LocalFileRole::ForgetLedger, owner, &good).is_err());
        }
        for role in &fx.invalid_roles {
            assert!(LocalFileRole::from_wire(role).is_err(), "{role}");
        }
    }

    #[test]
    fn owner_case_does_not_matter() {
        let upper = "0x00000000000000000000000000000000000000AA";
        let file = seal_local_file(&KEY, LocalFileRole::PendingStore, upper, b"abc").unwrap();
        assert_eq!(
            open_local_file(&KEY, LocalFileRole::PendingStore, OWNER, &file).unwrap(),
            b"abc"
        );
    }

    #[test]
    fn nonce_is_fresh_per_seal() {
        let a = seal_local_file(&KEY, LocalFileRole::PendingStore, OWNER, b"abc").unwrap();
        let b = seal_local_file(&KEY, LocalFileRole::PendingStore, OWNER, b"abc").unwrap();
        assert_ne!(a[5..HEADER_LENGTH], b[5..HEADER_LENGTH]);
    }

    #[test]
    fn wrong_role_owner_or_key_does_not_open() {
        for role in ROLES {
            let file = seal_local_file(&KEY, role, OWNER, b"abc").unwrap();
            for other in ROLES.into_iter().filter(|r| *r != role) {
                assert!(open_local_file(&KEY, other, OWNER, &file).is_err());
            }
            let other_owner = "0x00000000000000000000000000000000000000ab";
            assert!(open_local_file(&KEY, role, other_owner, &file).is_err());
            assert!(open_local_file(&[8u8; 32], role, OWNER, &file).is_err());
        }
    }

    #[test]
    fn any_changed_missing_or_added_byte_fails() {
        let role = LocalFileRole::PendingExtract;
        let file = seal_local_file(&KEY, role, OWNER, b"some plaintext").unwrap();
        for i in 0..file.len() {
            let mut bad = file.clone();
            bad[i] ^= 1;
            assert!(open_local_file(&KEY, role, OWNER, &bad).is_err(), "byte {i}");
        }
        for len in 0..file.len() {
            assert!(open_local_file(&KEY, role, OWNER, &file[..len]).is_err(), "len {len}");
        }
        let mut longer = file.clone();
        longer.push(0);
        assert!(open_local_file(&KEY, role, OWNER, &longer).is_err());
    }

    #[test]
    fn role_names_are_pinned() {
        for (role, name) in [
            (LocalFileRole::ForgetLedger, "forget-ledger"),
            (LocalFileRole::PendingStore, "pending-store"),
            (LocalFileRole::PendingExtract, "pending-extract"),
        ] {
            assert_eq!(role.as_str(), name);
            assert_eq!(LocalFileRole::from_wire(name).unwrap(), role);
        }
    }

    #[test]
    fn header_version() {
        assert_eq!(local_file_version(b"\x89TRL\x01"), Some(1));
        assert_eq!(local_file_version(b"\x89TRL\x02 newer"), Some(2));
        for data in [&b""[..], b"\x89TRL", b"\x89TRK\x01", b"TRLF\x01", b"c29tZQ==", b"{\"a\":1}"] {
            assert_eq!(local_file_version(data), None);
        }
    }

    #[test]
    fn an_old_base64_file_is_never_a_sealed_one() {
        // This nonce makes the old file start with the letters "TRLF".
        let mut nonce = [0u8; 24];
        nonce[..3].copy_from_slice(&[0x4d, 0x12, 0xc5]);
        let old = crate::crypto::encrypt_with_nonce(r#"{"v":1,"entries":[]}"#, &KEY, &nonce).unwrap();
        assert!(old.starts_with("TRLF"), "{old}");
        assert_eq!(local_file_version(old.as_bytes()), None);
    }

    #[test]
    fn errors_carry_no_content_key_or_owner() {
        let file = seal_local_file(&KEY, LocalFileRole::ForgetLedger, OWNER, b"SECRET").unwrap();
        let err = open_local_file(&[8u8; 32], LocalFileRole::ForgetLedger, OWNER, &file)
            .unwrap_err()
            .to_string();
        let bad_owner = seal_local_file(&KEY, LocalFileRole::ForgetLedger, "SECRET", b"x")
            .unwrap_err()
            .to_string();
        let bad_role = LocalFileRole::from_wire("SECRET").unwrap_err().to_string();
        for msg in [err, bad_owner, bad_role] {
            assert!(!msg.contains("SECRET") && !msg.contains("aa") && !msg.contains("07"), "{msg}");
        }
    }
}
