//! Minimal protobuf encoder for TotalReclaw fact payloads.
//!
//! Hand-rolled wire format matching `mcp/src/subgraph/store.ts:encodeFactProtobuf()`.
//!
//! Field numbers match server/proto/totalreclaw.proto:
//!   1: id (string), 2: timestamp (string), 3: owner (string),
//!   4: encrypted_blob (bytes), 5: blind_indices (repeated string),
//!   6: decay_score (double), 7: is_active (bool), 8: version (int32),
//!   9: (removed in v3 — now encrypted inside field 4),
//!   10: content_fp (string),
//!   11: (removed in v3 — now encrypted inside field 4),
//!   12: sequence_id (int64, server-assigned), 13: encrypted_embedding (string),
//!   14: index_scheme (varint; 1 = keyed blind indices, absent = legacy)

/// A fact payload ready for protobuf encoding and on-chain submission.
#[derive(Debug, Clone)]
pub struct FactPayload {
    pub id: String,
    pub timestamp: String,
    pub owner: String,
    pub encrypted_blob_hex: String,
    pub blind_indices: Vec<String>,
    pub decay_score: f64,
    pub source: String,
    pub content_fp: String,
    pub agent_id: String,
    pub encrypted_embedding: Option<String>,
    /// Outer protobuf schema version.
    /// - 3 = legacy (inner blob is the pre-v1 binary format).
    /// - 4 = Memory Taxonomy v1 (inner blob is a v1 JSON payload).
    /// A value of 0 is treated as `DEFAULT_PROTOBUF_VERSION` for back-compat.
    pub version: u32,
}

/// Default outer protobuf schema version (v3, for legacy callers).
pub const DEFAULT_PROTOBUF_VERSION: u32 = 3;

/// Memory Taxonomy v1 outer protobuf schema version.
/// Signals that the inner encrypted blob is a v1 JSON payload.
pub const PROTOBUF_VERSION_V4: u32 = 4;

/// Outer protobuf field 14 value for keyed blind indices (HKDF/HMAC scheme 1).
/// Covers: the three key labels, the tag domains, the lowercase-then-NFC
/// tokenizer, stems-only, the LSH message format and `fpKeyV2`. A change to any
/// of them is scheme 2.
pub const INDEX_SCHEME_KEYED_V1: u32 = 1;

/// Encode a fact payload as minimal protobuf wire format (legacy: UNKEYED
/// tags, no field 14). For scheme-1 facts use [`encode_fact_protobuf_keyed`].
pub fn encode_fact_protobuf(fact: &FactPayload) -> Vec<u8> {
    encode_fact(fact, 0)
}

/// Encode a scheme-1 fact: field 5 sorted ascending and deduplicated, and
/// field 14 `index_scheme = 1`. Always writes outer version 4 (`fact.version`
/// is ignored). Rejects any tag that is not 64 lowercase hex characters.
/// This is a shape check only, not a keyedness guarantee: a legacy unkeyed
/// `sha256(word)` is also 64 lowercase hex and passes it. Keyed tags must come
/// from `BlindIndexer` / `prepare_fact_v1_keyed`; the wire-boundary test
/// (no output equals a legacy sha256) is the control for callers.
pub fn encode_fact_protobuf_keyed(fact: &FactPayload) -> crate::Result<Vec<u8>> {
    for tag in &fact.blind_indices {
        if tag.len() != 64 || !tag.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err(crate::Error::InvalidInput(
                "keyed blind index must be 64 lowercase hex characters".into(),
            ));
        }
    }
    let mut keyed = fact.clone();
    keyed.version = PROTOBUF_VERSION_V4;
    Ok(encode_fact(&keyed, INDEX_SCHEME_KEYED_V1))
}

/// `index_scheme == 0` writes the legacy layout byte for byte.
fn encode_fact(fact: &FactPayload, index_scheme: u32) -> Vec<u8> {
    let mut buf = Vec::with_capacity(512);

    // Field 1: id (string)
    write_string(&mut buf, 1, &fact.id);
    // Field 2: timestamp (string)
    write_string(&mut buf, 2, &fact.timestamp);
    // Field 3: owner (string)
    write_string(&mut buf, 3, &fact.owner);
    // Field 4: encrypted_blob (bytes) — stored as hex, decode to raw bytes
    if let Ok(blob_bytes) = hex::decode(&fact.encrypted_blob_hex) {
        write_bytes(&mut buf, 4, &blob_bytes);
    }
    // Field 5: blind_indices (repeated string)
    if index_scheme == 0 {
        for index in &fact.blind_indices {
            write_string(&mut buf, 5, index);
        }
    } else {
        let sorted: std::collections::BTreeSet<&String> = fact.blind_indices.iter().collect();
        for index in sorted {
            write_string(&mut buf, 5, index);
        }
    }
    // Field 6: decay_score (double)
    write_double(&mut buf, 6, fact.decay_score);
    // Field 7: is_active (bool = varint 1)
    write_varint_field(&mut buf, 7, 1);
    // Field 8: version (int32) — 3 legacy, 4 for v1 taxonomy. 0 → default 3.
    let version = if fact.version == 0 {
        DEFAULT_PROTOBUF_VERSION
    } else {
        fact.version
    };
    write_varint_field(&mut buf, 8, version);
    // Fields 9 (source) and 11 (agent_id) removed in v3 — now encrypted inside field 4
    // Field 10: content_fp (string)
    write_string(&mut buf, 10, &fact.content_fp);
    // Field 12: sequence_id — assigned by subgraph, not set client-side
    // Field 13: encrypted_embedding (string)
    if let Some(ref emb) = fact.encrypted_embedding {
        write_string(&mut buf, 13, emb);
    }
    // Field 14: index_scheme (varint) — only for keyed payloads
    if index_scheme != 0 {
        write_varint_field(&mut buf, 14, index_scheme);
    }

    buf
}

/// The owner (field 3) of an encoded fact record, or `None` when the record
/// cannot be read as a whole, field 3 is not there exactly once, or it is not
/// UTF-8. A client checks it before it sends a record for an account.
///
/// Stricter than the readers in the clients, which take the first field 3 and
/// replace bad bytes (the indexer takes the last one).
pub fn fact_owner(payload: &[u8]) -> Option<String> {
    let mut at = 0usize;
    let varint = |at: &mut usize| -> Option<u64> {
        let mut value = 0u64;
        for shift in (0..35).step_by(7) {
            let byte = *payload.get(*at)?;
            *at += 1;
            value += u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    };
    let mut owner = None;
    while at < payload.len() {
        let key = varint(&mut at)?;
        match key % 8 {
            0 => {
                varint(&mut at)?;
            }
            1 => at = at.checked_add(8)?,
            2 => {
                let length = usize::try_from(varint(&mut at)?).ok()?;
                let end = at.checked_add(length)?;
                let field = payload.get(at..end)?;
                if key / 8 == 3 {
                    let text = std::str::from_utf8(field).ok()?;
                    if owner.replace(text.to_string()).is_some() {
                        return None;
                    }
                }
                at = end;
            }
            _ => return None,
        }
    }
    // A fixed-width field can end past the record.
    owner.filter(|_| at == payload.len())
}

/// Encode a tombstone protobuf for soft-deleting a fact.
///
/// `version`: outer protobuf schema version (3 legacy, 4 for v1 taxonomy).
/// A value of 0 defaults to `DEFAULT_PROTOBUF_VERSION` (3) for back-compat.
pub fn encode_tombstone_protobuf(fact_id: &str, owner: &str, version: u32) -> Vec<u8> {
    encode_tombstone(fact_id, owner, version, &chrono::Utc::now().to_rfc3339(), 0)
}

/// Encode a scheme-1 tombstone: [`encode_tombstone_protobuf`] with outer
/// version 4 plus field 14 `index_scheme = 1`. A tombstone without field 14 is
/// ignored by the keyed-scheme indexer.
pub fn encode_tombstone_protobuf_keyed(fact_id: &str, owner: &str) -> Vec<u8> {
    encode_tombstone_protobuf_keyed_at(fact_id, owner, &chrono::Utc::now().to_rfc3339())
}

/// [`encode_tombstone_protobuf_keyed`] with an explicit timestamp (field 2),
/// for byte-exact tests.
pub fn encode_tombstone_protobuf_keyed_at(fact_id: &str, owner: &str, timestamp: &str) -> Vec<u8> {
    encode_tombstone(fact_id, owner, PROTOBUF_VERSION_V4, timestamp, INDEX_SCHEME_KEYED_V1)
}

fn encode_tombstone(
    fact_id: &str,
    owner: &str,
    version: u32,
    timestamp: &str,
    index_scheme: u32,
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(128);

    write_string(&mut buf, 1, fact_id);
    write_string(&mut buf, 2, timestamp);
    write_string(&mut buf, 3, owner);
    // Empty encrypted blob
    write_bytes(&mut buf, 4, &[]);
    // decay_score = 0 (tombstone signal)
    write_double(&mut buf, 6, 0.0);
    // is_active = false
    write_varint_field(&mut buf, 7, 0);
    let v = if version == 0 {
        DEFAULT_PROTOBUF_VERSION
    } else {
        version
    };
    write_varint_field(&mut buf, 8, v);
    // Fields 9 (source) and 11 (agent_id) removed in v3
    if index_scheme != 0 {
        write_varint_field(&mut buf, 14, index_scheme);
    }

    buf
}

// ---------------------------------------------------------------------------
// Wire-format helpers
// ---------------------------------------------------------------------------

fn write_string(buf: &mut Vec<u8>, field: u32, value: &str) {
    if value.is_empty() {
        return;
    }
    let data = value.as_bytes();
    let key = (field << 3) | 2; // wire type 2 = length-delimited
    encode_varint(buf, key);
    encode_varint(buf, data.len() as u32);
    buf.extend_from_slice(data);
}

fn write_bytes(buf: &mut Vec<u8>, field: u32, value: &[u8]) {
    let key = (field << 3) | 2;
    encode_varint(buf, key);
    encode_varint(buf, value.len() as u32);
    buf.extend_from_slice(value);
}

fn write_double(buf: &mut Vec<u8>, field: u32, value: f64) {
    let key = (field << 3) | 1; // wire type 1 = 64-bit
    encode_varint(buf, key);
    buf.extend_from_slice(&value.to_le_bytes());
}

fn write_varint_field(buf: &mut Vec<u8>, field: u32, value: u32) {
    let key = (field << 3) | 0; // wire type 0 = varint
    encode_varint(buf, key);
    encode_varint(buf, value);
}

fn encode_varint(buf: &mut Vec<u8>, mut value: u32) {
    loop {
        if value <= 0x7f {
            buf.push(value as u8);
            break;
        }
        buf.push(((value & 0x7f) | 0x80) as u8);
        value >>= 7;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_varint_encoding() {
        let mut buf = Vec::new();
        encode_varint(&mut buf, 1);
        assert_eq!(buf, vec![1]);

        buf.clear();
        encode_varint(&mut buf, 300);
        assert_eq!(buf, vec![0xAC, 0x02]);
    }

    #[test]
    fn test_encode_fact_protobuf() {
        let payload = FactPayload {
            id: "test-id".into(),
            timestamp: "2026-01-01T00:00:00Z".into(),
            owner: "0xABCD".into(),
            encrypted_blob_hex: "deadbeef".into(),
            blind_indices: vec!["hash1".into(), "hash2".into()],
            decay_score: 0.8,
            source: "zeroclaw_fact".into(),
            content_fp: "fp123".into(),
            agent_id: "zeroclaw".into(),
            encrypted_embedding: None,
            version: 0, // 0 → default (v3)
        };
        let encoded = encode_fact_protobuf(&payload);
        assert!(!encoded.is_empty());
        // Should contain the string "test-id" somewhere
        assert!(encoded.windows(7).any(|w| w == b"test-id"));
    }

    #[test]
    fn test_encode_fact_protobuf_v3_vs_v4() {
        let base = FactPayload {
            id: "test-id".into(),
            timestamp: "2026-01-01T00:00:00Z".into(),
            owner: "0xABCD".into(),
            encrypted_blob_hex: "deadbeef".into(),
            blind_indices: vec![],
            decay_score: 0.8,
            source: "".into(),
            content_fp: "fp".into(),
            agent_id: "".into(),
            encrypted_embedding: None,
            version: DEFAULT_PROTOBUF_VERSION,
        };
        let mut v4 = base.clone();
        v4.version = PROTOBUF_VERSION_V4;
        let encoded_v3 = encode_fact_protobuf(&base);
        let encoded_v4 = encode_fact_protobuf(&v4);
        assert_ne!(encoded_v3, encoded_v4);
        // Field 8 tag byte = (8<<3)|0 = 0x40
        assert!(encoded_v3.windows(2).any(|w| w == [0x40, 3]));
        assert!(encoded_v4.windows(2).any(|w| w == [0x40, 4]));
    }

    #[test]
    fn test_encode_tombstone_protobuf_version() {
        // Note: encode_tombstone_protobuf uses `chrono::Utc::now()` internally
        // so successive calls differ on the timestamp bytes. We verify the
        // version tag byte rather than byte-for-byte equality across calls.
        let ts_v3 = encode_tombstone_protobuf("id", "0xABCD", DEFAULT_PROTOBUF_VERSION);
        let ts_v4 = encode_tombstone_protobuf("id", "0xABCD", PROTOBUF_VERSION_V4);
        let ts_default = encode_tombstone_protobuf("id", "0xABCD", 0);
        assert!(ts_v3.windows(2).any(|w| w == [0x40, 3]));
        assert!(ts_v4.windows(2).any(|w| w == [0x40, 4]));
        // Default (0) → v3 tag
        assert!(ts_default.windows(2).any(|w| w == [0x40, 3]));
        // v4 tag not present in v3 output
        assert!(!ts_v3.windows(2).any(|w| w == [0x40, 4]));
    }
}
