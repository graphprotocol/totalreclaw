//! `bind_crypto` wasm-bindgen bindings (split out of the former monolithic wasm.rs).
//!
//! Shared imports + helpers (`to_js_error`, `parse_key_hex`, `keys_to_js`)
//! come from the parent module via `use super::*;`. Each `#[wasm_bindgen]`
//! export keeps its exact `js_name`, so the JS-visible surface is unchanged.

use super::*;

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

/// Derive encryption keys from a BIP-39 mnemonic (strict checksum validation).
///
/// Returns a JSON object with hex-encoded keys:
/// `{ auth_key, encryption_key, dedup_key, salt }`
#[wasm_bindgen(js_name = "deriveKeysFromMnemonic")]
pub fn wasm_derive_keys_from_mnemonic(mnemonic: &str) -> Result<JsValue, JsError> {
    let keys = crypto::derive_keys_from_mnemonic(mnemonic).map_err(to_js_error)?;
    keys_to_js(&keys)
}

/// Derive encryption keys from a BIP-39 mnemonic (lenient -- skips checksum).
///
/// Same return format as `deriveKeysFromMnemonic`.
///
/// Deprecated: bad-checksum phrases are refused for new setups (#926); use
/// only for legacy read and export.
#[wasm_bindgen(js_name = "deriveKeysFromMnemonicLenient")]
#[allow(deprecated)]
pub fn wasm_derive_keys_from_mnemonic_lenient(mnemonic: &str) -> Result<JsValue, JsError> {
    let keys = crypto::derive_keys_from_mnemonic_lenient(mnemonic).map_err(to_js_error)?;
    keys_to_js(&keys)
}

/// Classify a recovery phrase (#926).
///
/// Returns `"valid"`, `"non_canonical_whitespace"`, `"bad_checksum"` or
/// `"invalid"`. Never throws for a string, and returns no part of the phrase.
/// `"valid"` still allows ordinary whitespace at the ends: classify the string
/// you derive from, after your own trim.
#[wasm_bindgen(js_name = "phraseStatus")]
pub fn wasm_phrase_status(phrase: &str) -> String {
    crypto::phrase_status(phrase).as_str().to_string()
}

/// The canonical form of a phrase: NFKD, whitespace collapsed to single
/// spaces, ends trimmed. No case folding. Use it where a phrase is entered,
/// not on a phrase that is already stored (#944).
#[wasm_bindgen(js_name = "canonicalPhrase")]
pub fn wasm_canonical_phrase(phrase: &str) -> String {
    crypto::canonical_phrase(phrase)
}

/// Derive the 32-byte LSH seed from a BIP-39 mnemonic and salt.
///
/// `salt_hex`: 64-char hex string (32 bytes).
/// Returns hex-encoded 32-byte seed.
#[wasm_bindgen(js_name = "deriveLshSeed")]
pub fn wasm_derive_lsh_seed(mnemonic: &str, salt_hex: &str) -> Result<String, JsError> {
    let salt_bytes =
        hex::decode(salt_hex).map_err(|e| JsError::new(&format!("invalid salt hex: {}", e)))?;
    if salt_bytes.len() != 32 {
        return Err(JsError::new(&format!(
            "salt must be 32 bytes, got {}",
            salt_bytes.len()
        )));
    }
    let mut salt = [0u8; 32];
    salt.copy_from_slice(&salt_bytes);

    let seed = crypto::derive_lsh_seed(mnemonic, &salt).map_err(to_js_error)?;
    Ok(hex::encode(seed))
}

/// Compute SHA-256(authKey) as a hex string.
///
/// `auth_key_hex`: 64-char hex string (32 bytes).
#[wasm_bindgen(js_name = "computeAuthKeyHash")]
pub fn wasm_compute_auth_key_hash(auth_key_hex: &str) -> Result<String, JsError> {
    let key_bytes = hex::decode(auth_key_hex)
        .map_err(|e| JsError::new(&format!("invalid auth_key hex: {}", e)))?;
    if key_bytes.len() != 32 {
        return Err(JsError::new(&format!(
            "auth_key must be 32 bytes, got {}",
            key_bytes.len()
        )));
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&key_bytes);
    Ok(crypto::compute_auth_key_hash(&key))
}

// ---------------------------------------------------------------------------
// XChaCha20-Poly1305
// ---------------------------------------------------------------------------

/// Encrypt a UTF-8 plaintext with XChaCha20-Poly1305.
///
/// `encryption_key_hex`: 64-char hex string (32 bytes).
/// Returns base64-encoded ciphertext (wire format: nonce || tag || ciphertext).
#[wasm_bindgen(js_name = "encrypt")]
pub fn wasm_encrypt(plaintext: &str, encryption_key_hex: &str) -> Result<String, JsError> {
    let key = parse_key_hex(encryption_key_hex, "encryption_key")?;
    crypto::encrypt(plaintext, &key).map_err(to_js_error)
}

/// Decrypt a base64-encoded XChaCha20-Poly1305 blob.
///
/// `encryption_key_hex`: 64-char hex string (32 bytes).
/// Returns the plaintext UTF-8 string.
#[wasm_bindgen(js_name = "decrypt")]
pub fn wasm_decrypt(encrypted_base64: &str, encryption_key_hex: &str) -> Result<String, JsError> {
    let key = parse_key_hex(encryption_key_hex, "encryption_key")?;
    crypto::decrypt(encrypted_base64, &key).map_err(to_js_error)
}

// ---------------------------------------------------------------------------
// Blind indices
// ---------------------------------------------------------------------------

/// Generate blind indices (SHA-256 token hashes) for a text string.
///
/// Returns a JSON array of hex strings.
#[wasm_bindgen(js_name = "generateBlindIndices")]
pub fn wasm_generate_blind_indices(text: &str) -> Result<JsValue, JsError> {
    let indices = blind::generate_blind_indices(text);
    serde_wasm_bindgen::to_value(&indices).map_err(|e| JsError::new(&e.to_string()))
}

/// Generate blind indices for a search QUERY: like `generateBlindIndices`, but
/// English stop words produce no trapdoors (a stop-word-only query keeps them).
/// Use for queries only; facts being written keep `generateBlindIndices`.
///
/// Returns a JSON array of hex strings.
#[wasm_bindgen(js_name = "generateQueryBlindIndices")]
pub fn wasm_generate_query_blind_indices(query: &str) -> Result<JsValue, JsError> {
    let indices = blind::generate_query_blind_indices(query);
    serde_wasm_bindgen::to_value(&indices).map_err(|e| JsError::new(&e.to_string()))
}

/// Keyed blind-tag generator (index scheme 1). Construct from the vault's
/// `encryptionKey`; `indexKey` is derived inside core and never exposed (no
/// key getter, no string conversion).
#[wasm_bindgen]
pub struct WasmBlindIndexer {
    pub(crate) inner: blind::BlindIndexer,
}

#[wasm_bindgen]
impl WasmBlindIndexer {
    /// `encryption_key_hex`: 64-char hex string (32 bytes).
    #[wasm_bindgen(constructor)]
    pub fn new(encryption_key_hex: &str) -> Result<WasmBlindIndexer, JsError> {
        let key = parse_key_hex(encryption_key_hex, "encryption_key")?;
        let inner = blind::BlindIndexer::new(&key).map_err(to_js_error)?;
        Ok(WasmBlindIndexer { inner })
    }

    /// Stem tags of a text, sorted and deduplicated. JSON array of hex strings.
    #[wasm_bindgen(js_name = "stemTags")]
    pub fn stem_tags(&self, text: &str) -> Result<JsValue, JsError> {
        serde_wasm_bindgen::to_value(&self.inner.stem_tags(text))
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Stem tags of a QUERY, sorted and deduplicated: like `stemTags`, but
    /// English stop words give no stem tag (a query made only of stop words
    /// keeps them). Queries only; writes keep `stemTags`. JSON array of hex strings.
    #[wasm_bindgen(js_name = "queryStemTags")]
    pub fn query_stem_tags(&self, query: &str) -> Result<JsValue, JsError> {
        serde_wasm_bindgen::to_value(&self.inner.query_stem_tags(query))
            .map_err(|e| JsError::new(&e.to_string()))
    }

    /// Tag of an entity name (normalised in core).
    #[wasm_bindgen(js_name = "entityTag")]
    pub fn entity_tag(&self, name: &str) -> String {
        self.inner.entity_tag(name)
    }

    /// Tag of the digest-fact marker.
    #[wasm_bindgen(js_name = "digestMarkerTag")]
    pub fn digest_marker_tag(&self) -> String {
        self.inner.digest_marker_tag()
    }
}

/// Sort ascending and deduplicate a list of tags (call before batching a query).
#[wasm_bindgen(js_name = "sortDedupTags")]
pub fn wasm_sort_dedup_tags(tags: JsValue) -> Result<JsValue, JsError> {
    let tags: Vec<String> =
        serde_wasm_bindgen::from_value(tags).map_err(|e| JsError::new(&e.to_string()))?;
    serde_wasm_bindgen::to_value(&blind::sort_dedup_tags(tags))
        .map_err(|e| JsError::new(&e.to_string()))
}

// ---------------------------------------------------------------------------
// Content fingerprint
// ---------------------------------------------------------------------------

/// Content fingerprint v2 (index scheme 1): HMAC under `fpKeyV2`, which core
/// derives from `dedupKey`. Not interchangeable with `generateContentFingerprint`.
#[wasm_bindgen(js_name = "generateContentFingerprintV2")]
pub fn wasm_generate_content_fingerprint_v2(
    plaintext: &str,
    dedup_key_hex: &str,
) -> Result<String, JsError> {
    let key = parse_key_hex(dedup_key_hex, "dedup_key")?;
    fingerprint::generate_content_fingerprint_v2(plaintext, &key).map_err(to_js_error)
}

/// Compute HMAC-SHA256 content fingerprint.
///
/// `dedup_key_hex`: 64-char hex string (32 bytes).
/// Returns 64-char hex fingerprint.
#[wasm_bindgen(js_name = "generateContentFingerprint")]
pub fn wasm_generate_content_fingerprint(
    plaintext: &str,
    dedup_key_hex: &str,
) -> Result<String, JsError> {
    let key = parse_key_hex(dedup_key_hex, "dedup_key")?;
    Ok(fingerprint::generate_content_fingerprint(plaintext, &key))
}

/// Normalize text (NFC, lowercase, collapse whitespace, trim).
#[wasm_bindgen(js_name = "normalizeText")]
pub fn wasm_normalize_text(text: &str) -> String {
    fingerprint::normalize_text(text)
}

// ---------------------------------------------------------------------------
// Embedding codec (canonical f16 + universal decoder) — internal#479 Part A
// ---------------------------------------------------------------------------

/// Pack an embedding into the canonical pre-encryption payload string.
///
/// `embedding`: the f32 vector (production = 640-d Harrier output). A 640-d
/// vector is packed little-endian f16; any other length is packed f32 (the
/// 640 guard — see `embedding_codec`). Returns the base64 ASCII string that
/// the client encrypts before storage.
#[wasm_bindgen(js_name = "encodeEmbeddingCanonical")]
pub fn wasm_encode_embedding_canonical(embedding: &[f32]) -> Result<String, JsError> {
    // Fallible (#479 review): rejects NaN/±inf and finite f16 overflow —
    // fail-closed at the API boundary, never a silently poisoned payload.
    // Precondition: inputs should be f32-precision-exact (JS numbers are f64;
    // the &[f32] boundary rounds f64→f32 first — see the core doc comment).
    crate::embedding_codec::encode_embedding_canonical(embedding)
        .map_err(|e| JsError::new(&e.to_string()))
}

/// Decode any embedding payload into a Float32Array (the forever-reader).
///
/// Dispatch mirrors `decode_embedding_universal`: a payload beginning with `[`
/// is parsed as a JSON float array (legacy TS plugin); otherwise base64-decode
/// and infer width from the byte count (`640*2` → f16 upcast to f32, else a
/// multiple of 4 → f32). Bad input → `JsError`, never a wrong-dim vector.
#[wasm_bindgen(js_name = "decodeEmbeddingUniversal")]
pub fn wasm_decode_embedding_universal(payload: &str) -> Result<Vec<f32>, JsError> {
    crate::embedding_codec::decode_embedding_universal(payload).map_err(to_js_error)
}

