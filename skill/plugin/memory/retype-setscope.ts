/**
 * retype / set_scope pure operations for OpenClaw plugin — v1.1 taxonomy.
 *
 * Agents need to be able to reclassify an existing memory's `type`
 * (claim ↔ preference, etc.) or its `scope` (work ↔ personal ↔ health, ...)
 * without destroying the underlying text. The subgraph is append-only,
 * so like pin/unpin both operations tombstone the existing fact and
 * write a fresh v1.1 blob with the changed field. The new fact's
 * `superseded_by` points to the old fact id so cross-device readers see
 * the correct resolution.
 *
 * Why this module is separate from pin.ts
 * ---------------------------------------
 * `executePinOperation` is tightly coupled to `pin_status` handling
 * (idempotent short-circuit on matching status, decision-log recovery
 * for auto-supersede victims, feedback wiring into the tuning loop).
 * retype and set_scope are simpler — they don't short-circuit when the
 * new value equals the old (the user might be confirming a prior
 * auto-extraction's label) and they don't write feedback rows. Sharing
 * the transport / crypto deps with pin is still useful; callers pass
 * the same `RetypeSetScopeDeps` object.
 *
 * Scope and scanner surface
 * -------------------------
 * - No env-var reads — config is centralized in config.ts.
 * - No outbound HTTP — all network work happens inside the injected
 *   `submitBatch` dep (callers wire it to subgraph-store).
 * - No disk reads — callers supply an in-memory pre-loaded fact.
 */

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import {
  buildV1ClaimBlob,
  readCarriedFields,
  publicDate,
  mapTypeToCategory,
  readV1Blob,
  isV1RewriteBlob,
  V0_CATEGORY_TO_V1_TYPE,
  type PinStatus,
} from '../extraction/claims-helper.js';
import {
  isValidMemoryType,
  VALID_MEMORY_SCOPES,
} from '../extraction/extractor.js';
import type {
  MemoryType,
  MemorySource,
  MemoryScope,
  MemoryVolatility,
} from '../extraction/extractor.js';
import {
  encodeFactProtobufKeyed, PROTOBUF_VERSION_V4 } from '../subgraph/subgraph-store.js';
import { liveDecayScore } from '../subgraph/decay-score.js';
import type { SubgraphSearchFact } from '../subgraph/subgraph-search.js';
import { confirmIndexed, type ConfirmIndexedOptions } from '../subgraph/confirm-indexed.js';
import { ownPayloadId } from '../subgraph/fact-ids.js';

// Lazy-load WASM core — mirrors pin.ts pattern.
const requireWasm = createRequire(import.meta.url);
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  if (!_wasm) _wasm = requireWasm('@totalreclaw/core');
  return _wasm!;
}

/** Minimal FactPayload shape — intentionally duplicated from pin.ts so this module stays standalone. */
export interface FactPayload {
  id: string;
  timestamp: string;
  owner: string;
  encryptedBlob: string;
  blindIndices: string[];
  decayScore: number;
  source: string;
  contentFp: string;
  agentId: string;
  encryptedEmbedding?: string;
}

function encodeFactProtobufLocal(fact: FactPayload, version: number): Buffer {
  return encodeFactProtobufKeyed({ ...fact, version });
}

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

/** Injected dependencies — shared shape with pin.ts (owner, crypto, batch submitter, indices). */
export interface RetypeSetScopeDeps {
  owner: string;
  /** For the check after the write that it is indexed: the relay refuses a read without it. */
  authKeyHex?: string;
  sourceAgent: string;
  fetchFactById: (factId: string) => Promise<SubgraphSearchFact | null>;
  decryptBlob: (hexEncryptedBlob: string) => string;
  encryptBlob: (plaintext: string) => string; // returns hex
  submitBatch: (protobufPayloads: Buffer[]) => Promise<{ txHash: string; success: boolean }>;
  /** The rows of the batch about to be submitted (the forget's recent writes). */
  sending?: (rows: FactPayload[]) => void;
  /** The exact-duplicate fingerprint of the claim text, as a store sends it. */
  fingerprint: (text: string) => string;
  generateIndices: (text: string, entityNames: string[], storedEmbedding?: string | null) => Promise<{
    blindIndices: string[];
    encryptedEmbedding?: string;
  }>;
}

export interface RetypeSetScopeResult {
  success: boolean;
  fact_id: string;
  new_fact_id?: string;
  previous_type?: MemoryType;
  new_type?: MemoryType;
  previous_scope?: MemoryScope;
  new_scope?: MemoryScope;
  tx_hash?: string;
  error?: string;
  /**
   * Set to `true` when the on-chain batch was submitted successfully but the
   * subgraph indexer did not confirm the new fact id within the timeout
   * window (default 30s). The mutation IS on-chain — clients can rely on
   * `tx_hash` for observability — but a follow-up `recall`/`export` may
   * surface stale state for another few seconds. Resolves once the indexer
   * catches up. See `confirm-indexed.ts` for the polling implementation.
   */
  partial?: boolean;
}

// ---------------------------------------------------------------------------
// Normalized projector — takes decrypted plaintext, returns v1 shape for
// mutation. Shared between retype + set_scope.
// ---------------------------------------------------------------------------

interface NormalizedFact {
  text: string;
  type: MemoryType;
  source: MemorySource;
  scope?: MemoryScope;
  volatility?: MemoryVolatility;
  reasoning?: string;
  entities?: Array<{ name: string; type: string; role?: string }>;
  importance: number;
  confidence: number;
  createdAt: string;
  expiresAt?: string;
  /**
   * v1.1 pin state. Preserved across retype / set_scope so that pinned facts
   * remain pinned after a metadata edit. Issue #117 surfaced an adjacent gap
   * where this field was silently dropped on the rewrite path.
   */
  pinStatus?: PinStatus;
  /**
   * 3.3.1-rc.22 — embedder identity tag. Preserved across retype/set_scope
   * so the source claim's embedder isn't lost on metadata mutation. The
   * stored encrypted_embedding is regenerated by `deps.generateIndices`
   * downstream; the on-claim tag survives the mutation as a forward-compat
   * marker.
   */
  embeddingModelId?: string;
}

function projectFromDecrypted(decrypted: string): NormalizedFact | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(decrypted) as Record<string, unknown>;
  } catch {
    return null;
  }

  // v1 blob (schema_version "1.x")
  if (isV1RewriteBlob(parsed)) {
    const v1 = readV1Blob(decrypted);
    if (v1) {
      return {
        text: v1.text,
        type: v1.type,
        source: v1.source,
        scope: v1.scope,
        volatility: v1.volatility,
        reasoning: v1.reasoning,
        entities: v1.entities,
        importance: v1.importance,
        confidence: v1.confidence,
        createdAt: v1.createdAt,
        expiresAt: v1.expiresAt,
        pinStatus: v1.pinStatus,
        embeddingModelId: v1.embeddingModelId,
      };
    }
  }

  // v0 short-key blob — upgrade to v1 shape.
  if (typeof parsed.t === 'string' && typeof parsed.c === 'string') {
    const v0Type = typeof parsed.c === 'string' ? parsed.c : 'fact';
    const v1Type: MemoryType = V0_CATEGORY_TO_V1_TYPE[v0Type] ?? 'claim';
    const imp = typeof parsed.i === 'number' ? parsed.i : 5;
    const conf = typeof parsed.cf === 'number' ? parsed.cf : 0.85;
    const sa = typeof parsed.sa === 'string' ? parsed.sa : 'user-inferred';
    const validSource: MemorySource = (
      ['user', 'user-inferred', 'assistant', 'external', 'derived'] as const
    ).includes(sa as MemorySource)
      ? (sa as MemorySource)
      : 'user-inferred';
    const ea = typeof parsed.ea === 'string' ? parsed.ea : new Date().toISOString();
    const entities = Array.isArray(parsed.e)
      ? (parsed.e as unknown[])
          .map((e) => {
            if (!e || typeof e !== 'object') return null;
            const entity = e as Record<string, unknown>;
            const name = typeof entity.n === 'string' ? entity.n : '';
            const entType = typeof entity.tp === 'string' ? entity.tp : 'concept';
            if (!name) return null;
            const role = typeof entity.r === 'string' ? entity.r : undefined;
            return { name, type: entType, role };
          })
          .filter((e): e is { name: string; type: string; role?: string } => e !== null)
      : undefined;
    return {
      text: typeof parsed.t === 'string' ? parsed.t : '',
      type: v1Type,
      source: validSource,
      scope: undefined,
      volatility: undefined,
      reasoning: undefined,
      entities,
      importance: Math.max(1, Math.min(10, Math.round(imp))),
      confidence: Math.max(0, Math.min(1, conf)),
      createdAt: ea,
      pinStatus: parsed.st === 'p' ? 'pinned' : undefined,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Core: retrieve existing fact, decrypt, rewrite with mutated field
// ---------------------------------------------------------------------------

async function rewriteWithMutation(
  inputFactId: string,
  deps: RetypeSetScopeDeps,
  mutate: (existing: NormalizedFact) => NormalizedFact,
  confirmOpts?: ConfirmIndexedOptions,
): Promise<RetypeSetScopeResult> {
  // Either id form, any case, becomes the payload id; another account's id is
  // refused before any write. Tombstone, `superseded_by` and results use it.
  let factId: string;
  try {
    factId = ownPayloadId(deps.owner, inputFactId);
  } catch (err) {
    return {
      success: false,
      fact_id: typeof inputFactId === 'string' ? inputFactId : '',
      error: `Invalid memory id: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const existing = await deps.fetchFactById(factId);
  if (!existing) {
    return { success: false, fact_id: factId, error: `Fact not found: ${factId}` };
  }
  const blobHex = existing.encryptedBlob.startsWith('0x')
    ? existing.encryptedBlob.slice(2)
    : existing.encryptedBlob;
  let plaintext: string;
  try {
    plaintext = deps.decryptBlob(blobHex);
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to decrypt fact: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const current = projectFromDecrypted(plaintext);
  if (!current) {
    return {
      success: false,
      fact_id: factId,
      error: `Unrecognized blob shape for fact ${factId} — cannot retype/rescope`,
    };
  }

  const next = mutate(current);
  const newFactId = crypto.randomUUID();

  let canonicalJson: string;
  const carried = readCarriedFields(plaintext);
  const timestamp = publicDate(existing.createdAt, new Date().toISOString());
  try {
    canonicalJson = buildV1ClaimBlob({
      id: newFactId,
      text: next.text,
      type: next.type,
      source: next.source,
      scope: next.scope,
      volatility: next.volatility,
      reasoning: next.reasoning,
      entities: next.entities,
      importance: next.importance,
      confidence: next.confidence,
      // Keep the original date, expiry, metadata and agent_name (#954).
      ...carried,
      createdAt: carried.createdAt ?? timestamp,
      supersededBy: factId,
      // Issue #117 follow-up: preserve pin_status so that retype / set_scope
      // on a pinned fact does NOT silently un-pin it. Without this, a pinned
      // fact loses its immunity to auto-supersede after any metadata edit.
      pinStatus: next.pinStatus,
      // 3.3.1-rc.22 — preserve the source claim's embedder tag through
      // retype/set_scope rewrites. Distillation forward-compat.
      embeddingModelId: next.embeddingModelId,
    });
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to build v1 claim blob: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let newBlobHex: string;
  try {
    newBlobHex = deps.encryptBlob(canonicalJson);
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to encrypt updated claim: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const entityNames: string[] = next.entities
    ? next.entities
        .map((e) => e.name)
        .filter((n): n is string => typeof n === 'string' && n.length > 0)
    : [];
  // A missing embedding model is handled inside. What fails here fails the
  // change: a row without search tags could never be found again.
  let regenerated: { blindIndices: string[]; encryptedEmbedding?: string };
  let contentFp: string;
  try {
    regenerated = await deps.generateIndices(next.text, entityNames, existing.encryptedEmbedding);
    // Without it the same sentence would be stored again by a later save or import.
    contentFp = deps.fingerprint(next.text);
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to build search tags, nothing was changed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const tombstonePayload: FactPayload = {
    id: factId,
    timestamp: new Date().toISOString(),
    owner: deps.owner,
    encryptedBlob: '00',
    blindIndices: [],
    decayScore: 0,
    source: 'tombstone',
    contentFp: '',
    agentId: deps.sourceAgent,
  };
  const newPayload: FactPayload = {
    id: newFactId,
    // The old row's public createdAt: the subgraph's "originally created" (#954).
    timestamp,
    owner: deps.owner,
    encryptedBlob: newBlobHex,
    blindIndices: regenerated.blindIndices,
    decayScore: liveDecayScore(), // live fact = 1.0 (#789)
    source: 'openclaw-plugin-retype',
    contentFp,
    agentId: deps.sourceAgent,
    encryptedEmbedding: regenerated.encryptedEmbedding,
  };
  const payloads = [
    encodeFactProtobufLocal(tombstonePayload, /* legacy v3 */ 3),
    encodeFactProtobufLocal(newPayload, PROTOBUF_VERSION_V4),
  ];

  try {
    deps.sending?.([tombstonePayload, newPayload]);
    const { txHash, success } = await deps.submitBatch(payloads);
    if (!success) {
      return {
        success: false,
        fact_id: factId,
        error: 'On-chain batch submission failed',
        tx_hash: txHash,
      };
    }
    // Read-after-write: poll the subgraph until the new fact id is indexed
    // and active, OR the timeout (default 30s) elapses. On timeout (or if
    // the WASM bindings are unavailable / subgraph unreachable), surface
    // `partial: true` so the caller knows the chain write succeeded but the
    // indexer has not yet caught up. The confirm step is observational —
    // never fail the whole operation just because confirm step couldn't run.
    let indexed = false;
    try {
      const confirm = await confirmIndexed(newFactId, { ...confirmOpts, owner: deps.owner, authKeyHex: deps.authKeyHex });
      indexed = confirm.indexed;
    } catch {
      indexed = false;
    }
    return {
      success: true,
      fact_id: factId,
      new_fact_id: newFactId,
      previous_type: current.type,
      new_type: next.type,
      previous_scope: current.scope,
      new_scope: next.scope,
      tx_hash: txHash,
      ...(indexed ? {} : { partial: true }),
    };
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to submit retype/rescope batch: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Re-type an existing memory. Writes a new v1.1 claim with `type` changed;
 * tombstones the old fact. `superseded_by` on the new fact points to the
 * old id so cross-device readers see the correct resolution.
 */
export async function executeRetype(
  factId: string,
  newType: MemoryType,
  deps: RetypeSetScopeDeps,
  confirmOpts?: ConfirmIndexedOptions,
): Promise<RetypeSetScopeResult> {
  if (!isValidMemoryType(newType)) {
    return {
      success: false,
      fact_id: factId,
      error: `Invalid new type "${newType}". Must be one of: claim, preference, directive, commitment, episode, summary.`,
    };
  }
  return rewriteWithMutation(
    factId,
    deps,
    (current) => ({
      ...current,
      type: newType,
    }),
    confirmOpts,
  );
}

/**
 * Re-scope an existing memory. Writes a new v1.1 claim with `scope` changed;
 * tombstones the old fact.
 */
export async function executeSetScope(
  factId: string,
  newScope: MemoryScope,
  deps: RetypeSetScopeDeps,
  confirmOpts?: ConfirmIndexedOptions,
): Promise<RetypeSetScopeResult> {
  if (!(VALID_MEMORY_SCOPES as readonly string[]).includes(newScope)) {
    return {
      success: false,
      fact_id: factId,
      error: `Invalid new scope "${newScope}". Must be one of: ${VALID_MEMORY_SCOPES.join(', ')}.`,
    };
  }
  return rewriteWithMutation(
    factId,
    deps,
    (current) => ({
      ...current,
      scope: newScope,
    }),
    confirmOpts,
  );
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

export interface RetypeArgsValid {
  ok: true;
  factId: string;
  newType: MemoryType;
}
export interface RetypeArgsInvalid {
  ok: false;
  error: string;
}

export function validateRetypeArgs(args: unknown): RetypeArgsValid | RetypeArgsInvalid {
  if (typeof args !== 'object' || args === null) {
    return { ok: false, error: 'totalreclaw_retype requires an object argument.' };
  }
  const rec = args as Record<string, unknown>;
  const factId = rec.fact_id ?? rec.factId;
  if (typeof factId !== 'string' || factId.trim().length === 0) {
    return { ok: false, error: 'fact_id is required and must be a non-empty string.' };
  }
  const newType = rec.new_type ?? rec.newType ?? rec.type;
  if (typeof newType !== 'string' || !isValidMemoryType(newType)) {
    return {
      ok: false,
      error: `new_type must be one of: ${[...['claim', 'preference', 'directive', 'commitment', 'episode', 'summary']].join(', ')}`,
    };
  }
  return { ok: true, factId: factId.trim(), newType: newType as MemoryType };
}

export interface SetScopeArgsValid {
  ok: true;
  factId: string;
  newScope: MemoryScope;
}
export interface SetScopeArgsInvalid {
  ok: false;
  error: string;
}

export function validateSetScopeArgs(args: unknown): SetScopeArgsValid | SetScopeArgsInvalid {
  if (typeof args !== 'object' || args === null) {
    return { ok: false, error: 'totalreclaw_set_scope requires an object argument.' };
  }
  const rec = args as Record<string, unknown>;
  const factId = rec.fact_id ?? rec.factId;
  if (typeof factId !== 'string' || factId.trim().length === 0) {
    return { ok: false, error: 'fact_id is required and must be a non-empty string.' };
  }
  const newScope = rec.new_scope ?? rec.newScope ?? rec.scope;
  if (typeof newScope !== 'string' || !(VALID_MEMORY_SCOPES as readonly string[]).includes(newScope)) {
    return {
      ok: false,
      error: `new_scope must be one of: ${VALID_MEMORY_SCOPES.join(', ')}`,
    };
  }
  return { ok: true, factId: factId.trim(), newScope: newScope as MemoryScope };
}

// ---------------------------------------------------------------------------
// Export mapTypeToCategory re-export so callers (index.ts) don't need
// a separate import path.
// ---------------------------------------------------------------------------
export { mapTypeToCategory };
