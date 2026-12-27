/**
 * TotalReclaw MCP — the on-chain record of a fact.
 *
 * Core encodes it (keyed search tags, index scheme 1): field 5 sorted, field
 * 14 = 1, outer version 4, and never fields 9 (source) or 11 (agent_id).
 */

import { encodeFactProtobufKeyed, encodeTombstoneProtobufKeyed } from '@totalreclaw/core';

// Its own file: the OpenClaw plugin takes a copy (skill/scripts/sync-forget.mjs).
export { factOwner } from './fact-owner.js';

/**
 * Memory Taxonomy v1 outer protobuf wrapper version.
 *
 * The v1 contract (shipped 2026-04-18) mandates that all clients write
 * `version = 4` on the outer protobuf so the subgraph + cross-client
 * readers can recognize the inner blob as a v1 JSON `MemoryClaim`.
 *
 * Canonical source: `rust/totalreclaw-core/src/protobuf.rs`
 * (`PROTOBUF_VERSION_V4 = 4`). The WASM/PyO3 bindings do not re-export
 * this constant to TS; switch to an import from `@totalreclaw/core` if
 * they ever do.
 */
export const PROTOBUF_VERSION_V4 = 4;

export interface FactPayload {
  id: string;
  timestamp: string;
  owner: string;           // Smart Account address (hex)
  encryptedBlob: string;   // Hex-encoded XChaCha20-Poly1305 ciphertext
  blindIndices: string[];  // keyed tags, 64 lowercase hex each
  decayScore: number;
  /**
   * Write-path label (e.g. `mcp_remember`). NOT encoded on-chain: outer
   * field 9 left the wire in v3 (PRD-04 F8 / DEP-6). Kept on the type so
   * call sites compile unchanged — the Rust `FactPayload.source` and Python
   * `FactPayload.source` fields are likewise accepted and ignored.
   */
  source: string;
  contentFp: string;
  /**
   * Writer id (e.g. `mcp-server`). NOT encoded on-chain: outer field 11
   * left the wire in v3 (PRD-04 F8 / DEP-6). Kept for call-site
   * compatibility, mirroring Rust/Python `agent_id`.
   */
  agentId: string;
  encryptedEmbedding?: string;
}

/**
 * The bytes of one record. A record with `decayScore` 0 is a tombstone: core
 * writes it with an empty blob, so its other fields do not leave the client.
 */
export function encodeRecordKeyed(fact: FactPayload): Buffer {
  if (fact.decayScore === 0) {
    return Buffer.from(encodeTombstoneProtobufKeyed(fact.id, fact.owner));
  }
  return Buffer.from(encodeFactProtobufKeyed(JSON.stringify({
    id: fact.id,
    timestamp: fact.timestamp,
    owner: fact.owner,
    encrypted_blob_hex: fact.encryptedBlob,
    blind_indices: fact.blindIndices,
    decay_score: fact.decayScore,
    source: fact.source,
    content_fp: fact.contentFp,
    agent_id: fact.agentId,
    encrypted_embedding: fact.encryptedEmbedding ?? null,
  })));
}
