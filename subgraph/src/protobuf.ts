/**
 * Minimal Protobuf decoder for TotalReclawFact messages in AssemblyScript.
 *
 * The subgraph runs AssemblyScript (NOT TypeScript). We cannot use protobufjs.
 * Instead, we implement a minimal wire-format decoder for the fields we need.
 *
 * Protobuf wire format reference:
 *   - Field key = (field_number << 3) | wire_type
 *   - Wire type 0 = varint (int32, bool, enum)
 *   - Wire type 1 = 64-bit (double)
 *   - Wire type 2 = length-delimited (string, bytes, embedded messages, repeated)
 *
 * TotalReclawFact fields (from totalreclaw.proto):
 *   1:  string id                    (wire type 2)
 *   2:  string timestamp             (wire type 2)
 *   3:  string owner                 (wire type 2) — not decoded; the sender is the owner
 *   4:  bytes encrypted_blob         (wire type 2) — XChaCha20-Poly1305 encrypted
 *   5:  repeated string blind_indices (wire type 2)
 *   6:  double decay_score           (wire type 1)
 *   7:  bool is_active               (wire type 0)
 *   8:  int32 version                (wire type 0)
 *   9:  (removed — encrypted in blob v3)
 *  10:  string content_fp            (wire type 2) — HMAC-SHA256 content fingerprint
 *  11:  (removed — encrypted in blob v3)
 *  12:  int64 sequence_id            (wire type 0) — monotonic per-user (varint)
 *  13:  string encrypted_embedding   (wire type 2) — XChaCha20-Poly1305 encrypted embedding (hex)
 *  14:  uint32 index_scheme          (wire type 0) — 1 = keyed blind indices (HMAC v1);
 *                                    absent = legacy. Written by the core encoder on facts
 *                                    AND tombstones.
 *
 * The parse is all or nothing: the bytes must be a whole sequence of fields
 * (field number at least 1; wire types 0, 1, 2 and 5; nothing cut, nothing left
 * over), and field 14 must appear exactly once, as a varint with the value 1.
 * Otherwise the payload does not count. Shared parse cases:
 * tests/parity/fixtures/payload-grammar-v1.json.
 *
 * Shared test vectors: tests/parity/fixtures/protobuf-index-scheme-vectors.json
 * (generated from the core encoder; the relay decoder loads the same file).
 */

import { Bytes, BigDecimal, BigInt } from "@graphprotocol/graph-ts";

// A record with a value outside the expected format is skipped as a whole. The
// largest record a client can write is just under 120,000 bytes (the bundler's
// calldata limit) with about 1,600 tags; measured with core 2.9.0 and 3.0.0-rc.3.
export const MAX_PAYLOAD_BYTES: i32 = 262144;
export const MAX_BLIND_INDICES: i32 = 4000;
export const MAX_CONTENT_FP_LEN: i32 = 256;
export const MAX_EMBEDDING_LEN: i32 = 65536;

export class DecodedFact {
  id: string;
  timestamp: string;
  encryptedBlob: Bytes;
  blindIndices: string[];
  decayScore: BigDecimal;
  isActive: boolean;
  version: i32;
  contentFp: string;
  sequenceId: i64;
  encryptedEmbedding: string;
  /** True when a value is outside the expected format; the other fields are then incomplete. */
  unexpected: boolean;
  /** True when the bytes are not a whole sequence of fields. */
  malformed: boolean;
  /** Value of field 14 sent as a varint. 0 when absent or outside 64 bits. */
  indexScheme: i64;
  /** How many times field 14 appears, in any wire type. */
  schemeFields: i32;

  constructor() {
    this.id = "";
    this.timestamp = "";
    this.encryptedBlob = Bytes.empty();
    this.blindIndices = [];
    this.decayScore = BigDecimal.zero();
    this.isActive = true;
    this.version = 0;
    this.contentFp = "";
    this.sequenceId = 0;
    this.encryptedEmbedding = "";
    this.unexpected = false;
    this.malformed = false;
    this.indexScheme = 0;
    this.schemeFields = 0;
  }
}

/** Only index_scheme == 1 counts. The mapping rule is total (design v2.1, section 6). */
export const INDEX_SCHEME_KEYED_V1: i64 = 1;

/** True when the whole payload was read and it carries field 14 = 1, once. */
export function isKeyedScheme(decoded: DecodedFact): boolean {
  if (decoded.malformed || decoded.unexpected) return false;
  return decoded.schemeFields == 1 && decoded.indexScheme == INDEX_SCHEME_KEYED_V1;
}

/**
 * A tombstone is what the core encoder writes for a forget: empty encrypted
 * blob and decay_score == 0.
 */
export function isTombstone(decoded: DecodedFact): boolean {
  return decoded.encryptedBlob.length == 0 && decoded.decayScore.equals(BigDecimal.zero());
}

/**
 * Decode a varint from the byte array starting at offset.
 * Returns [value, newOffset, overflow]. overflow is 1 when the value does not
 * fit 64 bits. newOffset is -1 when the varint is truncated
 * (continuation bit set on the last available byte) or longer than 10 bytes;
 * callers must stop decoding. A truncated varint must never yield a value
 * (0x81 cut short would otherwise read as 1).
 */
function decodeVarint(data: Bytes, offset: i32): i64[] {
  let result: i64 = 0;
  let shift: i32 = 0;
  let pos = offset;
  let overflow: i64 = 0;

  while (pos < data.length) {
    if (shift >= 64) return [0, -1, 0];
    let byte = data[pos] as i64;
    // The tenth byte has room for one bit.
    if (shift == 63 && (byte & 0x7e) != 0) overflow = 1;
    result |= (byte & 0x7f) << shift;
    pos++;
    if ((byte & 0x80) == 0) return [result, pos as i64, overflow];
    shift += 7;
  }

  return [0, -1, 0];
}

/** A search tag is 64 lowercase hex characters, checked on the raw bytes. */
function isTag(data: Bytes, offset: i32, len: i32): boolean {
  if (len != 64) return false;
  for (let i = 0; i < 64; i++) {
    let c = data[offset + i];
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

/**
 * Decode an TotalReclawFact from raw Protobuf bytes.
 *
 * Fields with an unknown number are skipped. Bytes that are not a whole field
 * set `malformed` and end the parse.
 */
export function decodeFact(data: Bytes): DecodedFact {
  let fact = new DecodedFact();
  if (data.length > MAX_PAYLOAD_BYTES) {
    fact.unexpected = true;
    return fact;
  }

  let blindIndexCount: i32 = 0;
  let offset: i32 = 0;

  while (offset < data.length) {
    // Read field key
    let keyResult = decodeVarint(data, offset);
    if (keyResult[1] < 0) {
      fact.malformed = true;
      break;
    }
    let key = keyResult[0] as u64;
    offset = keyResult[1] as i32;

    // 64 bits end to end: a narrower or cut key would let a very high field
    // number read as a real one (e.g. 2^32 + 0x70 as field 14).
    let fieldNumber: u64 = keyResult[2] != 0 ? u64.MAX_VALUE : key >> 3;
    let wireType = (key & 0x07) as i32;
    if (fieldNumber == 0) {
      fact.malformed = true;
      break;
    }
    if (fieldNumber == 14) fact.schemeFields++;

    if (wireType == 0) {
      // Varint
      let valResult = decodeVarint(data, offset);
      if (valResult[1] < 0) {
        fact.malformed = true;
        break;
      }
      let value = valResult[0];
      offset = valResult[1] as i32;

      if (fieldNumber == 7) {
        fact.isActive = value != 0;
      } else if (fieldNumber == 8) {
        fact.version = value as i32;
      } else if (fieldNumber == 12) {
        // sequence_id: decoded for completeness, but the mapping assigns
        // its own monotonic sequence IDs from GlobalState
        fact.sequenceId = value;
      } else if (fieldNumber == 14) {
        fact.indexScheme = valResult[2] != 0 ? 0 : value;
      }
    } else if (wireType == 1) {
      // 64-bit (double)
      if (offset + 8 > data.length) {
        fact.malformed = true;
        break;
      }

      if (fieldNumber == 6) {
        // decay_score (#374 fix): protobuf encodes this f64 as 8 little-endian
        // bytes. Reassemble them into a u64 and reinterpret the bits as an
        // IEEE-754 double. Previously this was stubbed to a constant 1.0, so a
        // tombstone's decay_score=0 never reached the mapping and `isActive`
        // (computed as decayScore >= INACTIVE_THRESHOLD) never flipped to
        // false on a forget — the relay hot view dropped the fact but the
        // on-chain ledger kept it active.
        let bits: u64 = 0;
        for (let b = 0; b < 8; b++) {
          bits = bits | (u64(data[offset + b]) << u64(8 * b));
        }
        let dval = reinterpret<f64>(bits);
        // A malformed or malicious double must never reach BigDecimal.fromString:
        // "NaN" / "Infinity" / "-Infinity" throw and halt indexing for EVERY user
        // (the mapping fails deterministically, so the subgraph sticks at that
        // block). `isFinite` rejects NaN and ±Infinity; we then clamp to the valid
        // [0,1] decay-score domain, which also bounds any absurd finite value, and
        // floor negligible magnitudes to 0 so toString() can't emit exponent
        // notation that BigDecimal might not parse.
        if (!isFinite(dval) || dval < 0.0) {
          dval = 0.0;
        } else if (dval > 1.0) {
          dval = 1.0;
        } else if (dval < 1e-6) {
          dval = 0.0;
        }
        fact.decayScore = BigDecimal.fromString(dval.toString());
      }
      offset += 8;
    } else if (wireType == 2) {
      // Length-delimited
      let lenResult = decodeVarint(data, offset);
      if (lenResult[1] < 0) {
        fact.malformed = true;
        break;
      }
      let len64 = lenResult[0];
      offset = lenResult[1] as i32;

      // Compare in i64 so a huge or negative length can never pass.
      if (lenResult[2] != 0 || len64 < 0 || len64 > (data.length - offset) as i64) {
        fact.malformed = true;
        break;
      }
      let len = len64 as i32;

      // Checked before the value is copied or converted.
      if (fieldNumber == 5) blindIndexCount++;
      if (
        (fieldNumber == 5 && (blindIndexCount > MAX_BLIND_INDICES || !isTag(data, offset, len))) ||
        (fieldNumber == 10 && len > MAX_CONTENT_FP_LEN) ||
        (fieldNumber == 13 && len > MAX_EMBEDDING_LEN)
      ) {
        fact.unexpected = true;
        break;
      }

      let slice = data.subarray(offset, offset + len);
      // Convert Uint8Array to Bytes so toString() does UTF-8 decoding
      // (Uint8Array.toString() returns comma-separated numbers in AssemblyScript)
      let sliceBytes = Bytes.fromUint8Array(slice);

      if (fieldNumber == 1) {
        fact.id = sliceBytes.toString();
      } else if (fieldNumber == 2) {
        fact.timestamp = sliceBytes.toString();
      } else if (fieldNumber == 4) {
        fact.encryptedBlob = sliceBytes;
      } else if (fieldNumber == 5) {
        let indices = fact.blindIndices;
        indices.push(sliceBytes.toString());
        fact.blindIndices = indices;
      } else if (fieldNumber == 10) {
        fact.contentFp = sliceBytes.toString();
      } else if (fieldNumber == 13) {
        fact.encryptedEmbedding = sliceBytes.toString();
      }

      offset += len;
    } else if (wireType == 5) {
      // 32-bit fixed
      if (offset + 4 > data.length) {
        fact.malformed = true;
        break;
      }
      offset += 4;
    } else {
      // Unknown wire type: cannot be skipped
      fact.malformed = true;
      break;
    }
  }

  return fact;
}
