//! Store pipeline — pure computation phase (encrypt, index, encode).
//!
//! This module provides the I/O-free "prepare" phase of fact storage.
//! The host language handles all network I/O (relay submission, dedup checks).
//!
//! Pipeline:
//!   text + embedding -> encrypt -> keyed stem, entity and LSH tags -> protobuf -> PreparedFact
//!
//! The host then takes `PreparedFact.protobuf_bytes` and submits via relay.
//! For UserOp construction, the host uses `build_single_calldata()` or
//! `build_batch_calldata()` to wrap the protobuf in ABI-encoded calldata.

use base64::Engine;

use crate::blind::{self, BlindIndexer};
use crate::crypto;
use crate::fingerprint;
use crate::lsh::LshHasher;
use crate::protobuf::{self, FactPayload};
#[cfg(feature = "managed")]
use crate::userop;
use crate::Result;

// ---------------------------------------------------------------------------
// PreparedFact
// ---------------------------------------------------------------------------

/// A fact prepared for on-chain storage (all pure computation done).
///
/// The host takes `protobuf_bytes` and submits via relay or
/// wraps in a UserOp using `build_single_calldata()`.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct PreparedFact {
    /// UUID v7 fact identifier.
    pub fact_id: String,
    /// RFC 3339 timestamp (millisecond precision).
    pub timestamp: String,
    /// Owner address (Smart Account or wallet).
    pub owner: String,
    /// Hex-encoded XChaCha20-Poly1305 encrypted content.
    pub encrypted_blob_hex: String,
    /// Keyed blind indices: stem, entity and LSH bucket tags.
    pub blind_indices: Vec<String>,
    /// Normalized importance score (0.0-1.0).
    pub decay_score: f64,
    /// Source tag (e.g. "zeroclaw_fact", "auto_extraction").
    pub source: String,
    /// HMAC-SHA256 content fingerprint for exact dedup.
    pub content_fp: String,
    /// Agent identifier.
    pub agent_id: String,
    /// Base64-encoded XChaCha20-Poly1305 encrypted embedding (optional).
    pub encrypted_embedding: Option<String>,
    /// Raw protobuf bytes ready for relay submission or UserOp wrapping.
    pub protobuf_bytes: Vec<u8>,
}

/// Ids and lengths only, never memory text (#1008).
impl std::fmt::Debug for PreparedFact {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreparedFact")
            .field("fact_id", &self.fact_id)
            .field("encrypted_blob_len", &self.encrypted_blob_hex.len())
            .field("blind_indices", &self.blind_indices.len())
            .finish_non_exhaustive()
    }
}

// ---------------------------------------------------------------------------
// decayScore rule (graphprotocol/totalreclaw#789)
// ---------------------------------------------------------------------------

/// On-chain `decayScore` (protobuf field 6) for every LIVE fact: `1.0`.
///
/// `decayScore` is a liveness flag, not an importance scale. `0` = tombstone,
/// `1.0` = live. It carries no importance: readers take importance from the
/// encrypted blob. Tombstones keep writing exactly `0` and must never go
/// through this function.
pub const LIVE_DECAY_SCORE: f64 = 1.0;

/// The subgraph marks a fact inactive when `decayScore < INACTIVE_THRESHOLD`
/// (`subgraph/src/mapping.ts`, `isActive = decayScore >= 0.3`). Kept here only
/// so a drift test can assert [`LIVE_DECAY_SCORE`] stays above it.
pub const SUBGRAPH_INACTIVE_THRESHOLD: f64 = 0.3;

/// The single definition of the live-fact `decayScore` written by every client
/// (Rust, WASM, PyO3, MCP, plugin). Always [`LIVE_DECAY_SCORE`].
pub fn live_decay_score() -> f64 {
    LIVE_DECAY_SCORE
}

// ---------------------------------------------------------------------------
// Public API — pure computation, no I/O
// ---------------------------------------------------------------------------

/// Build ABI-encoded calldata for a single fact submission.
///
/// Wraps the protobuf bytes as `SimpleAccount.execute(DataEdge, 0, protobuf)`.
/// Returns the ABI-encoded calldata ready for a UserOp's `callData` field.
#[cfg(feature = "managed")]
pub fn build_single_calldata(prepared: &PreparedFact) -> Vec<u8> {
    userop::encode_single_call(&prepared.protobuf_bytes)
}

/// Build ABI-encoded calldata for a batch fact submission.
///
/// Wraps multiple protobuf payloads as `SimpleAccount.executeBatch(...)`.
/// Uses `execute()` for single-payload batches (no overhead).
/// Max batch size: 15 (matches extraction cap).
#[cfg(feature = "managed")]
pub fn build_batch_calldata(prepared: &[PreparedFact]) -> Result<Vec<u8>> {
    let payloads: Vec<Vec<u8>> = prepared.iter().map(|p| p.protobuf_bytes.clone()).collect();
    userop::encode_batch_call(&payloads)
}

/// Prepare a Memory Taxonomy v1 tombstone with `index_scheme = 1` (field 14).
pub fn prepare_tombstone_v1_keyed(fact_id: &str, owner: &str) -> Vec<u8> {
    protobuf::encode_tombstone_protobuf_keyed(fact_id, owner)
}

/// Prepare a Memory Taxonomy v1 fact with keyed blind indices (index scheme 1).
///
/// Pure computation, no I/O. `envelope_json` is the serialized v1 claim; it is
/// encrypted as it is.
///
/// - `blind_indices` = stem tags + keyed LSH tags + one tag per entity name
///   (+ the digest marker tag when `digest_marker`), all derived here, sorted
///   and deduplicated;
/// - `content_fp` is the v2 fingerprint (`fpKeyV2`);
/// - the protobuf carries field 14 `index_scheme = 1`.
///
/// Derives `indexKey`, `lshBucketKey` and `fpKeyV2` from the keys it is given.
/// `importance` stays in the envelope; `decayScore` is [`live_decay_score`].
pub fn prepare_fact_v1_keyed(
    envelope_json: &str,
    text_for_blind_indices: &str,
    entity_names: &[String],
    digest_marker: bool,
    encryption_key: &[u8; 32],
    dedup_key: &[u8; 32],
    lsh_hasher: &LshHasher,
    embedding: &[f32],
    importance: f64,
    source: &str,
    owner: &str,
    agent_id: &str,
) -> Result<PreparedFact> {
    let fact_id = uuid::Uuid::now_v7().to_string();
    let timestamp = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);

    let encrypted_blob_b64 = crypto::encrypt(envelope_json, encryption_key)?;
    let encrypted_blob_bytes = base64::engine::general_purpose::STANDARD
        .decode(&encrypted_blob_b64)
        .map_err(|e| crate::Error::Crypto(e.to_string()))?;
    let encrypted_blob_hex = hex::encode(&encrypted_blob_bytes);

    let indexer = BlindIndexer::new(encryption_key)?;
    let mut tags = indexer.stem_tags(text_for_blind_indices);
    let embedding_f64: Vec<f64> = embedding.iter().map(|&f| f as f64).collect();
    tags.extend(lsh_hasher.hash_keyed(&embedding_f64)?);
    tags.extend(entity_names.iter().map(|name| indexer.entity_tag(name)));
    if digest_marker {
        tags.push(indexer.digest_marker_tag());
    }
    let blind_indices = blind::sort_dedup_tags(tags);

    let content_fp = fingerprint::generate_content_fingerprint_v2(text_for_blind_indices, dedup_key)?;
    let encrypted_embedding = encrypt_embedding(embedding, encryption_key)?;
    // decayScore is a liveness flag, not importance (#789). Importance is
    // carried in the encrypted envelope only.
    let _ = importance;
    let decay_score = live_decay_score();

    let payload = FactPayload {
        id: fact_id.clone(),
        timestamp: timestamp.clone(),
        owner: owner.to_string(),
        encrypted_blob_hex: encrypted_blob_hex.clone(),
        blind_indices: blind_indices.clone(),
        decay_score,
        source: source.to_string(),
        content_fp: content_fp.clone(),
        agent_id: agent_id.to_string(),
        encrypted_embedding: Some(encrypted_embedding.clone()),
    };
    let protobuf_bytes = protobuf::encode_fact_protobuf_keyed(&payload)?;

    Ok(PreparedFact {
        fact_id,
        timestamp,
        owner: owner.to_string(),
        encrypted_blob_hex,
        blind_indices,
        decay_score,
        source: source.to_string(),
        content_fp,
        agent_id: agent_id.to_string(),
        encrypted_embedding: Some(encrypted_embedding),
        protobuf_bytes,
    })
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/// Encrypt an embedding vector with XChaCha20-Poly1305.
///
/// Pipeline: float32 -> LE bytes -> base64 -> XChaCha20-Poly1305 encrypt -> base64.
/// Matches the TypeScript and memory crate implementations.
fn encrypt_embedding(embedding: &[f32], encryption_key: &[u8; 32]) -> Result<String> {
    let emb_bytes: Vec<u8> = embedding.iter().flat_map(|f| f.to_le_bytes()).collect();
    let emb_b64 = base64::engine::general_purpose::STANDARD.encode(&emb_bytes);
    crypto::encrypt(&emb_b64, encryption_key)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lsh::LshHasher;

    /// Test mnemonic (BIP-39 "abandon" mnemonic).
    const TEST_MNEMONIC: &str = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

    fn test_keys() -> (crypto::DerivedKeys, LshHasher) {
        let keys = crypto::derive_keys_from_mnemonic(TEST_MNEMONIC).unwrap();
        let lsh_seed = crypto::derive_lsh_seed(TEST_MNEMONIC, &keys.salt).unwrap();
        let lsh_hasher = LshHasher::new(&lsh_seed, 640).unwrap();
        (keys, lsh_hasher)
    }

    fn dummy_embedding() -> Vec<f32> {
        // 640-dim unit vector (first component = 1.0, rest = 0.0)
        let mut emb = vec![0.0f32; 640];
        emb[0] = 1.0;
        emb
    }

    /// `prepare_fact_v1_keyed` with a small envelope and the given importance.
    fn prepare(text: &str, importance: f64, keys: &crypto::DerivedKeys, lsh_hasher: &LshHasher) -> PreparedFact {
        let envelope = serde_json::json!({ "t": text }).to_string();
        prepare_fact_v1_keyed(
            &envelope,
            text,
            &[],
            false,
            &keys.encryption_key,
            &keys.dedup_key,
            lsh_hasher,
            &dummy_embedding(),
            importance,
            "auto_extraction",
            "0xABCD1234",
            "test_agent",
        )
        .unwrap()
    }

    #[test]
    fn test_prepare_fact_returns_valid_struct() {
        let (keys, lsh_hasher) = test_keys();
        let prepared = prepare("User prefers dark mode", 8.0, &keys, &lsh_hasher);

        assert!(uuid::Uuid::parse_str(&prepared.fact_id).is_ok());
        assert!(prepared.timestamp.contains('T') && prepared.timestamp.ends_with('Z'));
        assert_eq!(prepared.owner, "0xABCD1234");
        assert_eq!(prepared.source, "auto_extraction");
        assert_eq!(prepared.agent_id, "test_agent");
        assert!((prepared.decay_score - 1.0).abs() < 1e-10);
        assert!(!prepared.encrypted_blob_hex.is_empty());
        assert!(hex::decode(&prepared.encrypted_blob_hex).is_ok());
        // Stem tags of "user prefers dark mode" + 20 LSH tags.
        assert_eq!(prepared.blind_indices.len(), 4 + 20);
        assert_eq!(prepared.content_fp.len(), 64);
        assert!(hex::decode(&prepared.content_fp).is_ok());
        assert!(prepared.encrypted_embedding.is_some());
        assert!(prepared
            .protobuf_bytes
            .windows(prepared.fact_id.len())
            .any(|w| w == prepared.fact_id.as_bytes()));
    }

    #[test]
    fn test_prepare_fact_decay_score_is_constant() {
        let (keys, lsh_hasher) = test_keys();
        // decayScore carries no importance (#789): every live fact is 1.0.
        for importance in [0.0, 1.0, 2.0, 5.0, 8.0, 10.0, 15.0, -5.0, f64::NAN] {
            let prepared = prepare("test", importance, &keys, &lsh_hasher);
            assert!((prepared.decay_score - 1.0).abs() < 1e-10, "importance {importance}");
        }
    }

    #[test]
    fn test_prepare_fact_content_fingerprint_deterministic() {
        let (keys, lsh_hasher) = test_keys();
        let p1 = prepare("User prefers dark mode", 8.0, &keys, &lsh_hasher);
        let p2 = prepare("User prefers dark mode", 8.0, &keys, &lsh_hasher);
        assert_eq!(p1.content_fp, p2.content_fp);
        assert_ne!(p1.fact_id, p2.fact_id);
    }

    #[test]
    fn test_prepare_fact_encrypted_content_is_the_envelope() {
        let (keys, lsh_hasher) = test_keys();
        let prepared = prepare("Secret fact content", 8.0, &keys, &lsh_hasher);
        let encrypted_bytes = hex::decode(&prepared.encrypted_blob_hex).unwrap();
        let encrypted_b64 = base64::engine::general_purpose::STANDARD.encode(&encrypted_bytes);
        let decrypted = crypto::decrypt(&encrypted_b64, &keys.encryption_key).unwrap();
        assert_eq!(decrypted, r#"{"t":"Secret fact content"}"#);
    }

    #[test]
    fn test_prepare_fact_encrypted_embedding_decryptable() {
        let (keys, lsh_hasher) = test_keys();
        let prepared = prepare("test", 8.0, &keys, &lsh_hasher);
        let enc_emb = prepared.encrypted_embedding.as_ref().unwrap();
        let decrypted_b64 = crypto::decrypt(enc_emb, &keys.encryption_key).unwrap();
        let emb_bytes = base64::engine::general_purpose::STANDARD.decode(&decrypted_b64).unwrap();
        let recovered: Vec<f32> = emb_bytes
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect();
        assert_eq!(recovered.len(), 640);
        assert!((recovered[0] - 1.0).abs() < 1e-6);
        assert!((recovered[1] - 0.0).abs() < 1e-6);
    }

    #[test]
    fn a_tombstone_holds_the_fact_id() {
        let tombstone = prepare_tombstone_v1_keyed("test-fact-id", "0xABCD");
        assert!(tombstone.windows("test-fact-id".len()).any(|w| w == b"test-fact-id"));
    }

    #[cfg(feature = "managed")]
    mod managed_tests {
        use super::*;

        #[test]
        fn test_build_single_calldata() {
            let (keys, lsh_hasher) = test_keys();
            let prepared = prepare("test fact", 8.0, &keys, &lsh_hasher);
            let calldata = build_single_calldata(&prepared);
            // execute() selector
            assert_eq!(&calldata[..4], &[0xb6, 0x1d, 0x27, 0xf6]);
            assert_eq!(calldata, userop::encode_single_call(&prepared.protobuf_bytes));
            assert!(calldata.len() > 100);
        }

        #[test]
        fn test_build_batch_calldata() {
            let (keys, lsh_hasher) = test_keys();
            let p1 = prepare("fact one", 8.0, &keys, &lsh_hasher);
            let p2 = prepare("fact two", 6.0, &keys, &lsh_hasher);
            let calldata = build_batch_calldata(&[p1, p2]).unwrap();
            // executeBatch() selector
            assert_eq!(&calldata[..4], &[0x47, 0xe1, 0xda, 0x2a]);
        }

        #[test]
        fn test_build_batch_single_uses_execute() {
            let (keys, lsh_hasher) = test_keys();
            let p1 = prepare("single fact", 8.0, &keys, &lsh_hasher);
            let calldata = build_batch_calldata(&[p1]).unwrap();
            assert_eq!(&calldata[..4], &[0xb6, 0x1d, 0x27, 0xf6]);
        }
    }
}
