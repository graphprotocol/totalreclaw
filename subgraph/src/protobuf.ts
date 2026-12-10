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
 *   3:  string owner                 (wire type 2)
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
 */

import { Bytes, BigDecimal, BigInt } from "@graphprotocol/graph-ts";

export class DecodedFact {
  id: string;
  timestamp: string;
  owner: string;
  encryptedBlob: Bytes;
  blindIndices: string[];
  decayScore: BigDecimal;
  isActive: boolean;
  version: i32;
  contentFp: string;
  sequenceId: i64;
  encryptedEmbedding: string;

  constructor() {
    this.id = "";
    this.timestamp = "";
    this.owner = "";
    this.encryptedBlob = Bytes.empty();
    this.blindIndices = [];
    this.decayScore = BigDecimal.zero();
    this.isActive = true;
    this.version = 0;
    this.contentFp = "";
    this.sequenceId = 0;
    this.encryptedEmbedding = "";
  }
}

/**
 * Decode a varint from the byte array starting at offset.
 * Returns [value, newOffset].
 */
function decodeVarint(data: Bytes, offset: i32): i64[] {
  let result: i64 = 0;
  let shift: i32 = 0;
  let pos = offset;

  while (pos < data.length) {
    let byte = data[pos] as i64;
    result |= (byte & 0x7f) << shift;
    pos++;
    if ((byte & 0x80) == 0) break;
    shift += 7;
  }

  return [result, pos as i64];
}

/**
 * Decode an TotalReclawFact from raw Protobuf bytes.
 *
 * This is a best-effort decoder. If the payload is malformed or contains
 * fields we do not recognize, we skip them gracefully.
 */
export function decodeFact(data: Bytes): DecodedFact {
  let fact = new DecodedFact();

  let offset: i32 = 0;

  while (offset < data.length) {
    // Read field key
    let keyResult = decodeVarint(data, offset);
    let key = keyResult[0] as i32;
    offset = keyResult[1] as i32;

    let fieldNumber = key >> 3;
    let wireType = key & 0x07;

    if (wireType == 0) {
      // Varint
      let valResult = decodeVarint(data, offset);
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
      }
    } else if (wireType == 1) {
      // 64-bit (double)
      if (offset + 8 > data.length) break;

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
        } else if (dval < 1e-12) {
          dval = 0.0;
        }
        fact.decayScore = BigDecimal.fromString(dval.toString());
      }
      offset += 8;
    } else if (wireType == 2) {
      // Length-delimited
      let lenResult = decodeVarint(data, offset);
      let lenI64 = lenResult[0]; // keep as i64 — do NOT truncate to i32 yet
      offset = lenResult[1] as i32;

      // Validate the declared length in i64 against the bytes that remain.
      // Truncating to i32 first and testing `offset + len` overflows for a
      // length near 0x7fffffff (wraps negative, so the check passes and the
      // slice reads out of range), and a negative length would move `offset`
      // backwards into an infinite loop. A bad length ends the message.
      let remaining: i64 = (data.length as i64) - (offset as i64);
      if (lenI64 < 0 || lenI64 > remaining) break;

      let len = lenI64 as i32; // now provably 0 <= len <= remaining, fits i32
      let slice = data.subarray(offset, offset + len);
      // Convert Uint8Array to Bytes so toString() does UTF-8 decoding
      // (Uint8Array.toString() returns comma-separated numbers in AssemblyScript)
      let sliceBytes = Bytes.fromUint8Array(slice);

      if (fieldNumber == 1) {
        fact.id = sliceBytes.toString();
      } else if (fieldNumber == 2) {
        fact.timestamp = sliceBytes.toString();
      } else if (fieldNumber == 3) {
        fact.owner = sliceBytes.toString();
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
      offset += 4;
    } else {
      // Unknown wire type — cannot skip safely, bail out
      break;
    }
  }

  return fact;
}
