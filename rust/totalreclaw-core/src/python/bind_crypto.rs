//! `bind_crypto` PyO3 bindings (split out of the former monolithic python.rs).
//!
//! Shared imports + helpers (`to_pyerr`, `bytes_to_array32`) come from the
//! parent module via `use super::*;`. Registered in `super`'s `#[pymodule]`.

use super::*;

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

/// Derive all crypto keys from a BIP-39 mnemonic (strict checksum validation).
///
/// Returns a dict with keys: salt, auth_key, encryption_key, dedup_key (all bytes).
#[pyfunction]
#[pyo3(name = "derive_keys_from_mnemonic")]
pub(crate) fn py_derive_keys_from_mnemonic(
    py: Python<'_>,
    mnemonic: &Bound<'_, PyString>,
) -> PyResult<PyObject> {
    let keys = crypto::derive_keys_from_mnemonic(phrase_str(mnemonic)?).map_err(to_pyerr)?;
    keys_to_dict(py, &keys)
}

/// Derive all crypto keys from a BIP-39 mnemonic (lenient -- skips checksum).
///
/// Returns a dict with keys: salt, auth_key, encryption_key, dedup_key (all bytes).
///
/// Deprecated: bad-checksum phrases are refused for new setups (#926); use
/// only for legacy read and export.
#[pyfunction]
#[pyo3(name = "derive_keys_from_mnemonic_lenient")]
#[allow(deprecated)]
pub(crate) fn py_derive_keys_from_mnemonic_lenient(
    py: Python<'_>,
    mnemonic: &Bound<'_, PyString>,
) -> PyResult<PyObject> {
    let keys = crypto::derive_keys_from_mnemonic_lenient(phrase_str(mnemonic)?).map_err(to_pyerr)?;
    keys_to_dict(py, &keys)
}

/// Classify a recovery phrase (#926).
///
/// Returns ``"valid"``, ``"non_canonical_whitespace"``, ``"bad_checksum"`` or
/// ``"invalid"``. Never raises for a ``str``: a lone surrogate (``os.environ``
/// yields them for non-UTF-8 bytes) is read as U+FFFD, because the
/// ``UnicodeEncodeError`` it would otherwise raise carries the whole string.
/// ``"valid"`` still allows ordinary whitespace at the ends: classify the
/// string you derive from, after your own trim.
#[pyfunction]
#[pyo3(name = "phrase_status")]
pub(crate) fn py_phrase_status(phrase: &Bound<'_, PyString>) -> &'static str {
    crypto::phrase_status(&crate::python::lossy(phrase)).as_str()
}

/// The canonical form of a phrase: NFKD, whitespace collapsed to single
/// spaces, ends trimmed. No case folding. Use it where a phrase is entered,
/// not on a phrase that is already stored (#944).
#[pyfunction]
#[pyo3(name = "canonical_phrase")]
pub(crate) fn py_canonical_phrase(phrase: &Bound<'_, PyString>) -> String {
    crypto::canonical_phrase(&crate::python::lossy(phrase))
}

/// Build a Python dict from DerivedKeys.
pub(crate) fn keys_to_dict(py: Python<'_>, keys: &crypto::DerivedKeys) -> PyResult<PyObject> {
    let dict = PyDict::new(py);
    dict.set_item("salt", PyBytes::new(py, &keys.salt))?;
    dict.set_item("auth_key", PyBytes::new(py, &keys.auth_key))?;
    dict.set_item("encryption_key", PyBytes::new(py, &keys.encryption_key))?;
    dict.set_item("dedup_key", PyBytes::new(py, &keys.dedup_key))?;
    Ok(dict.into())
}

/// Derive the 32-byte LSH seed from a BIP-39 mnemonic and salt.
///
/// Returns bytes (32 bytes).
#[pyfunction]
#[pyo3(name = "derive_lsh_seed")]
pub(crate) fn py_derive_lsh_seed<'py>(
    py: Python<'py>,
    mnemonic: &Bound<'py, PyString>,
    salt: &[u8],
) -> PyResult<Bound<'py, PyBytes>> {
    let mnemonic = phrase_str(mnemonic)?;
    let salt_arr = bytes_to_array32(salt)?;
    let seed = crypto::derive_lsh_seed(mnemonic, &salt_arr).map_err(to_pyerr)?;
    Ok(PyBytes::new(py, &seed))
}

/// Compute SHA-256(authKey) as a hex string.
#[pyfunction]
#[pyo3(name = "compute_auth_key_hash")]
pub(crate) fn py_compute_auth_key_hash(auth_key: &[u8]) -> PyResult<String> {
    let arr = bytes_to_array32(auth_key)?;
    Ok(crypto::compute_auth_key_hash(&arr))
}

// ---------------------------------------------------------------------------
// Encryption
// ---------------------------------------------------------------------------

/// Encrypt a UTF-8 plaintext string with XChaCha20-Poly1305.
///
/// Returns base64-encoded ciphertext (wire format: nonce || tag || ciphertext).
#[pyfunction]
#[pyo3(name = "encrypt")]
pub(crate) fn py_encrypt(plaintext: &pyo3::Bound<'_, pyo3::types::PyString>, encryption_key: &[u8]) -> PyResult<String> {
    let plaintext = &*crate::python::lossy(plaintext);
    let key = bytes_to_array32(encryption_key)?;
    crypto::encrypt(plaintext, &key).map_err(to_pyerr)
}

/// Decrypt a base64-encoded XChaCha20-Poly1305 blob back to a UTF-8 string.
#[pyfunction]
#[pyo3(name = "decrypt")]
pub(crate) fn py_decrypt(encrypted_base64: &str, encryption_key: &[u8]) -> PyResult<String> {
    let key = bytes_to_array32(encryption_key)?;
    crypto::decrypt(encrypted_base64, &key).map_err(to_pyerr)
}

// ---------------------------------------------------------------------------
// Blind indices
// ---------------------------------------------------------------------------

/// Generate blind indices (SHA-256 hashes of tokens + stems) for a text string.
///
/// Returns a list of hex strings.
#[pyfunction]
#[pyo3(name = "generate_blind_indices")]
pub(crate) fn py_generate_blind_indices(text: &pyo3::Bound<'_, pyo3::types::PyString>) -> Vec<String> {
    let text = &*crate::python::lossy(text);
    blind::generate_blind_indices(text)
}

/// Generate blind indices for a search QUERY: like `generate_blind_indices`,
/// but English stop words produce no trapdoors (a stop-word-only query keeps
/// them). Use for queries only; facts being written keep `generate_blind_indices`.
#[pyfunction]
#[pyo3(name = "generate_query_blind_indices")]
pub(crate) fn py_generate_query_blind_indices(query: &pyo3::Bound<'_, pyo3::types::PyString>) -> Vec<String> {
    let query = &*crate::python::lossy(query);
    blind::generate_query_blind_indices(query)
}

/// Keyed blind-tag generator (index scheme 1).
///
/// Construct from the vault's ``encryption_key``; ``indexKey`` is derived
/// inside core and never exposed (no key getter, no ``__repr__``).
#[pyclass(name = "BlindIndexer")]
pub(crate) struct PyBlindIndexer {
    pub(crate) inner: blind::BlindIndexer,
}

#[pymethods]
impl PyBlindIndexer {
    #[new]
    fn new(encryption_key: &[u8]) -> PyResult<Self> {
        let key = bytes_to_array32(encryption_key)?;
        let inner = blind::BlindIndexer::new(&key).map_err(to_pyerr)?;
        Ok(Self { inner })
    }

    /// Stem tags of a text, sorted and deduplicated (list of hex strings).
    fn stem_tags(&self, text: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<Vec<String>> {
        Ok(self.inner.stem_tags(crate::python::input(text)?))
    }

    /// Stem tags of a QUERY, sorted and deduplicated: like ``stem_tags``, but
    /// English stop words give no stem tag (a query made only of stop words
    /// keeps them). Queries only; writes keep ``stem_tags``.
    fn query_stem_tags(&self, query: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<Vec<String>> {
        Ok(self.inner.query_stem_tags(crate::python::input(query)?))
    }

    /// Tag of an entity name (normalised in core).
    fn entity_tag(&self, name: &pyo3::Bound<'_, pyo3::types::PyString>) -> PyResult<String> {
        Ok(self.inner.entity_tag(crate::python::input(name)?))
    }

    /// Tag of the digest-fact marker.
    fn digest_marker_tag(&self) -> String {
        self.inner.digest_marker_tag()
    }
}

/// Sort ascending and deduplicate a list of tags (call before batching a query).
#[pyfunction]
#[pyo3(name = "sort_dedup_tags")]
pub(crate) fn py_sort_dedup_tags(tags: Vec<String>) -> Vec<String> {
    blind::sort_dedup_tags(tags)
}

// ---------------------------------------------------------------------------
// Content fingerprint
// ---------------------------------------------------------------------------

/// Content fingerprint v2 (index scheme 1): HMAC under ``fpKeyV2``, derived in
/// core from ``dedup_key``. Not interchangeable with ``generate_content_fingerprint``.
#[pyfunction]
#[pyo3(name = "generate_content_fingerprint_v2")]
pub(crate) fn py_generate_content_fingerprint_v2(plaintext: &pyo3::Bound<'_, pyo3::types::PyString>, dedup_key: &[u8]) -> PyResult<String> {
    let plaintext = &*crate::python::lossy(plaintext);
    let key = bytes_to_array32(dedup_key)?;
    fingerprint::generate_content_fingerprint_v2(plaintext, &key).map_err(to_pyerr)
}

/// Compute HMAC-SHA256 content fingerprint. Returns 64-char hex string.
#[pyfunction]
#[pyo3(name = "generate_content_fingerprint")]
pub(crate) fn py_generate_content_fingerprint(plaintext: &pyo3::Bound<'_, pyo3::types::PyString>, dedup_key: &[u8]) -> PyResult<String> {
    let plaintext = &*crate::python::lossy(plaintext);
    let key = bytes_to_array32(dedup_key)?;
    Ok(fingerprint::generate_content_fingerprint(plaintext, &key))
}

/// Normalize text for deterministic fingerprinting (NFC, lowercase, collapse whitespace, trim).
#[pyfunction]
#[pyo3(name = "normalize_text")]
pub(crate) fn py_normalize_text(text: &pyo3::Bound<'_, pyo3::types::PyString>) -> String {
    let text = &*crate::python::lossy(text);
    fingerprint::normalize_text(text)
}

// ---------------------------------------------------------------------------
// Embedding codec (canonical f16 + universal decoder) — internal#479 Part A
// ---------------------------------------------------------------------------

/// Pack an embedding into the canonical pre-encryption payload string.
///
/// ``embedding``: ``list[float]`` (production = 640-d Harrier output). A 640-d
/// vector is packed little-endian f16; any other length is packed f32 (the
/// 640 guard — see ``embedding_codec``). Returns the base64 ASCII string that
/// the client encrypts before storage.
#[pyfunction]
#[pyo3(name = "encode_embedding_canonical")]
pub(crate) fn py_encode_embedding_canonical(embedding: Vec<f32>) -> PyResult<String> {
    // Fallible (#479 review): rejects NaN/±inf and finite f16 overflow —
    // stricter than struct '<e' (which packs NaN/inf); fail-closed for
    // immutable on-chain data. Precondition: f32-precision-exact inputs
    // (Python floats are f64; this boundary rounds f64→f32 first — see the
    // core doc comment on double rounding).
    crate::embedding_codec::encode_embedding_canonical(&embedding).map_err(to_pyerr)
}

/// Decode any embedding payload into a ``list[float]`` (the forever-reader).
///
/// Dispatch mirrors ``decode_embedding_universal``: a payload beginning with
/// ``[`` is parsed as a JSON float array (legacy TS plugin); otherwise
/// base64-decode and infer width from the byte count (``640*2`` → f16 upcast
/// to f32, else a multiple of 4 → f32). Bad input → ``ValueError``, never a
/// wrong-dim vector.
#[pyfunction]
#[pyo3(name = "decode_embedding_universal")]
pub(crate) fn py_decode_embedding_universal(payload: &str) -> PyResult<Vec<f32>> {
    crate::embedding_codec::decode_embedding_universal(payload).map_err(to_pyerr)
}

