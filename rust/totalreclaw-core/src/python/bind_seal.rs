//! PyO3 binding for the enclave sealing keyring (ENC-3).
//!
//! `SealingKeyring(root)` takes the root as a `bytearray`, copies it into a
//! zeroizing Rust buffer and overwrites the caller's `bytearray` with zeros
//! before returning (also when the root is rejected). Errors are
//! `ValueError("<code>: <fixed message>")` (see `enclave_seal::SealError`);
//! no exception class is exported, so the wheel-surface check in
//! `publish-pypi.yml` sees exactly one new name.

use super::*;
use crate::enclave_seal::{self, SealError};
use pyo3::exceptions::PyTypeError;
use pyo3::types::PyByteArray;
use zeroize::{Zeroize, Zeroizing};

fn seal_err(e: SealError) -> PyErr {
    PyValueError::new_err(e.to_string())
}

fn refuse_copy() -> PyErr {
    PyTypeError::new_err("SealingKeyring holds the sealing root and cannot be pickled or copied")
}

fn vault_str<'a>(vault_id: &'a Bound<'_, PyString>) -> PyResult<&'a str> {
    secret_str(vault_id, "invalid_vault_id: not valid Unicode")
}

/// Copy caller data (`bytes` or `bytearray`) into a zeroizing buffer. Data over
/// the limit is refused before it is copied.
fn data_from_py(obj: &Bound<'_, PyAny>) -> PyResult<Zeroizing<Vec<u8>>> {
    if obj.len().is_ok_and(|len| len > enclave_seal::MAX_PLAINTEXT_LEN) {
        return Err(seal_err(SealError::InvalidPlaintext));
    }
    if let Ok(b) = obj.downcast::<PyBytes>() {
        return Ok(Zeroizing::new(b.as_bytes().to_vec()));
    }
    if let Ok(ba) = obj.downcast::<PyByteArray>() {
        return Ok(Zeroizing::new(ba.to_vec()));
    }
    Err(PyTypeError::new_err("plaintext must be bytes or bytearray"))
}

/// The enclave's sealing keys (XChaCha20-Poly1305 under HKDF-SHA256 keys
/// derived from one root). The root never leaves Rust; see
/// ``rust/totalreclaw-core/src/enclave_seal.rs`` for the key hierarchy and
/// the blob format.
#[pyclass(name = "SealingKeyring", module = "totalreclaw_core")]
pub(crate) struct PySealingKeyring {
    inner: enclave_seal::SealingKeyring,
}

#[pymethods]
impl PySealingKeyring {
    /// ``root``: a 32-byte ``bytearray``. It is overwritten with zeros
    /// before this returns, whether or not the root is accepted.
    #[new]
    fn new(root: &Bound<'_, PyAny>) -> PyResult<Self> {
        // Not a subclass: the wipe below is the only thing that touches the buffer.
        let buffer = root
            .downcast_exact::<PyByteArray>()
            .map_err(|_| PyTypeError::new_err("root must be a bytearray (it is wiped after import)"))?;
        // SAFETY: the GIL is held and no Python code runs while `bytes` is in use,
        // so nothing else can read, resize or free the buffer.
        let bytes = unsafe { buffer.as_bytes_mut() };
        let inner = enclave_seal::SealingKeyring::from_root(bytes);
        bytes.zeroize();
        Ok(Self { inner: inner.map_err(seal_err)? })
    }

    /// Public 16-hex fingerprint of the root.
    fn root_id(&self) -> PyResult<String> {
        self.inner.root_id().map_err(seal_err)
    }

    fn seal_vault<'py>(
        &self,
        py: Python<'py>,
        vault_id: &Bound<'py, PyString>,
        plaintext: &Bound<'py, PyAny>,
        aad: &[u8],
    ) -> PyResult<Bound<'py, PyBytes>> {
        let data = data_from_py(plaintext)?;
        let sealed = self.inner.seal_vault(vault_str(vault_id)?, &data, aad).map_err(seal_err)?;
        Ok(PyBytes::new(py, &sealed))
    }

    fn open_vault<'py>(
        &self,
        py: Python<'py>,
        vault_id: &Bound<'py, PyString>,
        sealed: &[u8],
        aad: &[u8],
    ) -> PyResult<Bound<'py, PyBytes>> {
        let plaintext = self
            .inner
            .open_vault(vault_str(vault_id)?, sealed, aad)
            .map_err(seal_err)?;
        Ok(PyBytes::new(py, &plaintext))
    }

    fn seal_instance<'py>(&self, py: Python<'py>, plaintext: &Bound<'py, PyAny>, aad: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let data = data_from_py(plaintext)?;
        let sealed = self.inner.seal_instance(&data, aad).map_err(seal_err)?;
        Ok(PyBytes::new(py, &sealed))
    }

    fn open_instance<'py>(&self, py: Python<'py>, sealed: &[u8], aad: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let plaintext = self.inner.open_instance(sealed, aad).map_err(seal_err)?;
        Ok(PyBytes::new(py, &plaintext))
    }

    fn seal_snapshot<'py>(&self, py: Python<'py>, plaintext: &Bound<'py, PyAny>, aad: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let data = data_from_py(plaintext)?;
        let sealed = self.inner.seal_snapshot(&data, aad).map_err(seal_err)?;
        Ok(PyBytes::new(py, &sealed))
    }

    fn open_snapshot<'py>(&self, py: Python<'py>, sealed: &[u8], aad: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let plaintext = self.inner.open_snapshot(sealed, aad).map_err(seal_err)?;
        Ok(PyBytes::new(py, &plaintext))
    }

    /// ``audit_log.vault_hash`` for a lowercase ``vault_id`` (16 hex).
    fn vault_hash(&self, vault_id: &Bound<'_, PyString>) -> PyResult<String> {
        self.inner.vault_hash(vault_str(vault_id)?).map_err(seal_err)
    }

    /// Authentication code (32 bytes) of a database row. Compare it with
    /// ``hmac.compare_digest``.
    fn row_mac<'py>(&self, py: Python<'py>, message: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        Ok(PyBytes::new(py, &self.inner.row_mac(message).map_err(seal_err)?))
    }

    /// A 32-byte value that only this root can calculate from ``message``.
    fn token_mac<'py>(&self, py: Python<'py>, message: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        Ok(PyBytes::new(py, &self.inner.token_mac(message).map_err(seal_err)?))
    }

    /// Wipe the root. Idempotent.
    fn close(&mut self) {
        self.inner.close();
    }

    fn is_closed(&self) -> bool {
        self.inner.is_closed()
    }

    fn __repr__(&self) -> String {
        let closed = if self.inner.is_closed() { "True" } else { "False" };
        format!("SealingKeyring(closed={closed})")
    }

    fn __reduce__(&self) -> PyResult<()> {
        Err(refuse_copy())
    }

    fn __copy__(&self) -> PyResult<()> {
        Err(refuse_copy())
    }

    fn __deepcopy__(&self, _memo: &Bound<'_, PyAny>) -> PyResult<()> {
        Err(refuse_copy())
    }
}
