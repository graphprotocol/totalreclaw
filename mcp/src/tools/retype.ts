/**
 * `totalreclaw_retype` — change the v1 type of an existing memory.
 *
 * Implementation pattern mirrors `tools/pin.ts`: fetch the original, decrypt,
 * rebuild a new canonical claim with the type override, submit on-chain as a
 * two-payload batch (tombstone old + write new with `superseded_by` link).
 *
 * Spec: `docs/specs/totalreclaw/memory-taxonomy-v1.md` §3-new-MCP-tools.
 */

import { readFailureCause } from '../subgraph/read-block.js';
import { TOO_OLD, refusalIn } from '../subgraph/refused.js';
import crypto from 'node:crypto';
import { resolveMemoryId } from './helpers.js';
import type { SubgraphSearchFact } from '../subgraph/search.js';
import {
  MemoryBeingForgottenError,
  TOMBSTONE_BLOB_HEX,
  type RecentWriteInput,
  type Rewrite,
} from '../subgraph/recent-writes.js';
import { encodeRecordKeyed } from '../subgraph/store.js';
import { INDEX_SCHEME_OLDER_MSG, MEMORY_REMOVED_MSG, INDEX_SCHEME_UNCONFIRMED_MSG, INDEX_SCHEME_UNCONFIRMED_CODE } from '../subgraph/index-scheme-guard.js';
import { liveDecayScore } from '../subgraph/decay.js';
import {
  VALID_MEMORY_TYPES_V1,
  type MemoryTypeV1,
  type MemorySource,
  type MemoryScope,
  type MemoryVolatility,
} from '../v1-types.js';
import { buildV1ClaimBlob, publicDate, isV1RewriteBlob, type PinStatus } from '../claims-helper.js';
import type { MemoryEntityV1 } from '../v1-types.js';
import { rethrowIfQuota, shortErrorMessage, logWriteError } from './write-errors.js';
import { pinConfirmation, pinConfirmTokenSchema, type PinConfirmInput, type PinConfirmationFields } from '../pin-confirm.js';
import { blobIsPinned } from '../claims-helper.js';
import { ownPayloadIdOrRefusal } from '../subgraph/fact-ids.js';

// ── Tool definition ──────────────────────────────────────────────────────────

const RETYPE_DESCRIPTION =
  'Reclassify memory to different v1 type.\n' +
  '\nINVOKE WHEN USER SAYS:\n' +
  '- "that was actually a directive, not a preference"\n' +
  '- "more of a decision than a goal" / "retype as claim"\n' +
  '- "file that under directives/commitments"\n' +
  '\nDOES: builds v1 claim with new_type, links via superseded_by, tombstones original. Idempotent.\n' +
  '\nWHEN NOT TO USE:\n' +
  '- text wrong → totalreclaw_remember replaces=<old id>\n' +
  '- unsure which memory → totalreclaw_recall first\n' +
  '\nnew_type: claim|preference|directive|commitment|episode|summary.';

export const retypeToolDefinition = {
  name: 'totalreclaw_retype',
  description: RETYPE_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      memory_id: {
        type: 'string',
        description: 'The ID of the memory to retype (from a prior totalreclaw_recall result).',
      },
      fact_id: {
        type: 'string',
        description: 'Back-compat alias for `memory_id`. Prefer `memory_id`.',
      },
      new_type: {
        type: 'string',
        enum: [...VALID_MEMORY_TYPES_V1],
        description:
          'New Memory Taxonomy v1 type. One of: claim, preference, directive, commitment, episode, summary.',
      },
      confirm_token: pinConfirmTokenSchema,
    },
    // `memory_id` accepts a `fact_id` alias, so only `new_type` is strictly
    // required here; the handler validates the id presence.
    required: ['new_type'],
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

// ── Input validation ────────────────────────────────────────────────────────

interface ValidatedArgs {
  ok: boolean;
  memoryId: string;
  newType: MemoryTypeV1;
  error: string;
}

export function validateRetypeArgs(args: unknown): ValidatedArgs {
  if (!args || typeof args !== 'object') {
    return {
      ok: false,
      memoryId: '',
      newType: 'claim',
      error: 'Invalid input: memory_id and new_type are required',
    };
  }
  const record = args as Record<string, unknown>;
  // Canonical `memory_id`, `fact_id` accepted as alias (see tools/helpers.ts).
  const resolved = resolveMemoryId(record);
  if (!resolved.ok) {
    return { ok: false, memoryId: '', newType: 'claim', error: resolved.error };
  }
  const memoryId = resolved.memoryId;
  const newType = record.new_type;
  if (
    typeof newType !== 'string' ||
    !(VALID_MEMORY_TYPES_V1 as readonly string[]).includes(newType)
  ) {
    return {
      ok: false,
      memoryId: memoryId.trim(),
      newType: 'claim',
      error: `Invalid input: new_type must be one of ${VALID_MEMORY_TYPES_V1.join(', ')}`,
    };
  }
  return {
    ok: true,
    memoryId: memoryId.trim(),
    newType: newType as MemoryTypeV1,
    error: '',
  };
}

// ── Operation pattern ────────────────────────────────────────────────────────
//
// Rebuilds the blob with a v1 override.

export interface MetadataOpDeps {
  owner: string;
  sourceAgent: string;
  fetchFactById: (factId: string) => Promise<SubgraphSearchFact | null>;
  decryptBlob: (hexEncryptedBlob: string) => string;
  encryptBlob: (plaintext: string) => string; // returns hex
  /**
   * One UserOp. `rewrite` names the memory the new row copies, so that a
   * forget running beside it stops the write (#934).
   */
  submitBatch: (protobufPayloads: Buffer[], rewrite: Rewrite) => Promise<{ txHash: string; success: boolean }>;
  /** The v2 fingerprint of a claim's text, for its rewritten row. */
  contentFingerprint: (text: string) => string;
  generateIndices: (text: string, entityNames: string[], storedEmbedding?: string | null) => Promise<{
    blindIndices: string[];
    encryptedEmbedding?: string;
  }>;
  /**
   * internal#573 guard: the keyed-index scheme of the target fact (1 = keyed),
   * or `null` when it cannot be confirmed. Facts this process wrote resolve to
   * 1 without a query. A read block throws `RelayReadBlocked`. Required, so
   * every harness has to choose a value.
   */
  fetchIndexScheme: (factId: string) => Promise<number | 'removed' | null>;
  /**
   * Optional read-after-write hook. Called after submitBatch returns success;
   * polls the subgraph for the new fact id. Returning `false` causes the op
   * result to surface `partial: true`. When this dep is undefined the op
   * skips the wait entirely.
   */
  confirmIndexed?: (
    factId: string,
    expect?: 'active' | 'inactive',
  ) => Promise<boolean>;
  /**
   * Called once after submitBatch returned success, with the tombstone and
   * new payloads, so the process can serve the new id before the subgraph
   * indexes it. Best-effort: never throws into the op.
   */
  recordWrites?: (records: RecentWriteInput[]) => void;
}

export interface MetadataOpResult extends Partial<PinConfirmationFields> {
  success: boolean;
  memory_id: string;
  new_memory_id?: string;
  previous_value?: string;
  new_value?: string;
  idempotent?: boolean;
  tx_hash?: string;
  error?: string;
  error_code?: typeof INDEX_SCHEME_UNCONFIRMED_CODE;
  /**
   * Set when the chain write succeeded but the subgraph indexer didn't
   * confirm the new fact id within the timeout window. The mutation IS
   * on-chain — `tx_hash` is observable on the explorer — but a follow-up
   * recall/export may briefly surface stale state until the indexer catches
   * up. See `subgraph/confirm-indexed.ts`.
   */
  partial?: boolean;
}

/** Entities of a v0 short-key blob (`{n, tp, r}`) in the v1 shape. */
function v0Entities(raw: unknown): MemoryEntityV1[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: MemoryEntityV1[] = [];
  for (const e of raw as Array<{ n?: unknown; tp?: unknown; r?: unknown } | null>) {
    if (typeof e?.n !== 'string' || !e.n) continue;
    const entity: MemoryEntityV1 = {
      name: e.n,
      type: (typeof e.tp === 'string' ? e.tp : 'concept') as MemoryEntityV1['type'],
    };
    if (typeof e.r === 'string' && e.r) entity.role = e.r;
    out.push(entity);
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parse a decrypted blob into a MemoryClaimV1-shaped object. Handles three
 * input formats:
 *
 * 1. v1 canonical JSON (`{schema_version: "1.0", text, type, source, ...}`)
 * 2. v0 short-key canonical JSON (`{t, c, i, sa, ea, ...}`) — legacy plugin
 * 3. v0 plugin-legacy (`{text, metadata: {type, importance}}`)
 *
 * Returns a v1 shape that callers can mutate then pass to `buildV1ClaimBlob`.
 * The caller is responsible for overriding the specific field being updated.
 */
export function extractV1Fields(decrypted: string): {
  text: string;
  type: MemoryTypeV1;
  source: MemorySource;
  scope?: MemoryScope;
  volatility?: MemoryVolatility;
  reasoning?: string;
  importance?: number;
  confidence?: number;
  createdAt?: string;
  /** v1.1 pin state, carried through rewrites so retype / set_scope keep a pin. */
  pinStatus?: PinStatus;
  entities?: MemoryEntityV1[];
  expiresAt?: string;
  /** Provenance metadata (session_id, import source, Crystal fields). */
  metadata?: Record<string, unknown>;
  /** Top-level `agent_name` provenance label (string passthrough). */
  agentName?: string;
  /** Embedder identity tag (string passthrough). */
  embeddingModelId?: string;
} {
  try {
    const decodedClaim = JSON.parse(decrypted) as Record<string, unknown>;

    // v1 canonical path — presence of top-level text+type (closed enum) is
    // the signature; `schema_version` is omitted when equal to the default
    // (Rust `skip_serializing_if`), so we don't require it.
    if (isV1RewriteBlob(decodedClaim)) {
      return {
        text: String(decodedClaim.text),
        type: (VALID_MEMORY_TYPES_V1 as readonly string[]).includes(String(decodedClaim.type))
          ? (decodedClaim.type as MemoryTypeV1)
          : 'claim',
        source: typeof decodedClaim.source === 'string' ? (decodedClaim.source as MemorySource) : 'user-inferred',
        scope: typeof decodedClaim.scope === 'string' ? (decodedClaim.scope as MemoryScope) : undefined,
        volatility:
          typeof decodedClaim.volatility === 'string' ? (decodedClaim.volatility as MemoryVolatility) : undefined,
        reasoning: typeof decodedClaim.reasoning === 'string' ? decodedClaim.reasoning : undefined,
        importance: typeof decodedClaim.importance === 'number' ? decodedClaim.importance : undefined,
        confidence: typeof decodedClaim.confidence === 'number' ? decodedClaim.confidence : undefined,
        createdAt: typeof decodedClaim.created_at === 'string' ? decodedClaim.created_at : undefined,
        pinStatus:
          decodedClaim.pin_status === 'pinned' || decodedClaim.pin_status === 'unpinned'
            ? decodedClaim.pin_status
            : undefined,
        entities:
          Array.isArray(decodedClaim.entities) && decodedClaim.entities.length > 0
            ? (decodedClaim.entities as MemoryEntityV1[])
            : undefined,
        expiresAt: typeof decodedClaim.expires_at === 'string' ? decodedClaim.expires_at : undefined,
        agentName:
          typeof decodedClaim.agent_name === 'string' && decodedClaim.agent_name ? decodedClaim.agent_name : undefined,
        embeddingModelId:
          typeof decodedClaim.embedding_model_id === 'string' && decodedClaim.embedding_model_id
            ? decodedClaim.embedding_model_id
            : undefined,
        metadata:
          decodedClaim.metadata && typeof decodedClaim.metadata === 'object' && !Array.isArray(decodedClaim.metadata)
            ? (decodedClaim.metadata as Record<string, unknown>)
            : undefined,
      };
    }

    // v0 short-key canonical path — map `c` short-key to v1 type, default source user-inferred
    if (typeof decodedClaim.t === 'string') {
      const cMap: Record<string, MemoryTypeV1> = {
        fact: 'claim',
        claim: 'claim',
        ctx: 'claim',
        dec: 'claim',
        pref: 'preference',
        rule: 'directive',
        goal: 'commitment',
        epi: 'episode',
        sum: 'summary',
      };
      return {
        text: String(decodedClaim.t),
        type: cMap[String(decodedClaim.c)] ?? 'claim',
        source: 'user-inferred',
        importance:
          typeof decodedClaim.i === 'number' ? Math.max(1, Math.min(10, Math.round(decodedClaim.i))) : undefined,
        confidence: typeof decodedClaim.cf === 'number' ? Math.max(0, Math.min(1, decodedClaim.cf)) : undefined,
        entities: v0Entities(decodedClaim.e),
        // v0 canonical blobs mark a pin with st === 'p' (same as the pin tool's reader).
        pinStatus: decodedClaim.st === 'p' ? 'pinned' : undefined,
        createdAt: typeof decodedClaim.ea === 'string' ? decodedClaim.ea : undefined,
      };
    }

    // v0 plugin-legacy path
    if (typeof decodedClaim.text === 'string') {
      const meta = (decodedClaim.metadata as Record<string, unknown>) ?? {};
      const typeLegacyToV1: Record<string, MemoryTypeV1> = {
        fact: 'claim',
        context: 'claim',
        decision: 'claim',
        preference: 'preference',
        rule: 'directive',
        goal: 'commitment',
        episodic: 'episode',
        summary: 'summary',
      };
      const legacyType = typeof meta.type === 'string' ? meta.type : 'fact';
      const impFloat = typeof meta.importance === 'number' ? meta.importance : 0.5;
      return {
        text: String(decodedClaim.text),
        type: typeLegacyToV1[legacyType] ?? 'claim',
        source: 'user-inferred',
        importance: Math.max(1, Math.min(10, Math.round(impFloat * 10))),
        createdAt: typeof meta.created_at === 'string' ? meta.created_at : undefined,
      };
    }
  } catch {
    // fall through
  }

  // Raw-text fallback
  return {
    text: decrypted,
    type: 'claim',
    source: 'user-inferred',
  };
}

/**
 * Fields a retype / set_scope rewrite must carry over untouched: the pin
 * state (a pinned fact stays pinned), entities, expiry and provenance
 * metadata. Mirrors Hermes `retype_setscope.py`.
 */
export function carriedFields(
  e: ReturnType<typeof extractV1Fields>,
): Pick<Parameters<typeof buildV1ClaimBlob>[0], 'pinStatus' | 'entities' | 'expiresAt' | 'metadata' | 'agentName' | 'embeddingModelId'> {
  return {
    pinStatus: e.pinStatus,
    entities: e.entities,
    expiresAt: e.expiresAt,
    metadata: e.metadata,
    agentName: e.agentName,
    embeddingModelId: e.embeddingModelId,
  };
}

/**
 * Generic supersede operation. Used by retype + set_scope. Builds a fresh v1
 * blob with the caller's field override and submits a two-payload batch
 * (tombstone old + new fact with `superseded_by: old_id`).
 *
 * `buildOverride` produces the v1 claim input given the extracted original.
 * Returns `{ previousValue, newValue }` so the result can surface a readable
 * diff to the tool response.
 */
export async function executeMetadataOp<T>(
  inputMemoryId: string,
  deps: MetadataOpDeps,
  readCurrent: (extracted: ReturnType<typeof extractV1Fields>) => T,
  isNoop: (current: T, next: T) => boolean,
  buildOverride: (
    extracted: ReturnType<typeof extractV1Fields>,
    nextValue: T,
  ) => Parameters<typeof buildV1ClaimBlob>[0],
  nextValue: T,
  opName: string,
  confirm?: PinConfirmInput,
): Promise<MetadataOpResult> {
  // 0. The payload id, from either form (DataEdge V1 and V2). Another
  // account's id is refused before anything is read or written.
  const own = ownPayloadIdOrRefusal(deps.owner, inputMemoryId);
  if (own.error) return { success: false, memory_id: inputMemoryId, error: own.error };
  const memoryId = own.id;

  // 1. Fetch the original fact
  let existing: SubgraphSearchFact | null;
  try {
    existing = await deps.fetchFactById(memoryId);
  } catch (err) {
    return {
      success: false,
      memory_id: memoryId,
      error: refusalIn(err)
        ? `Nothing was changed. ${TOO_OLD}`
        : `Nothing was changed: the memory could not be read (${readFailureCause(err)}). Try again later.`,
    };
  }
  if (!existing) {
    return {
      success: false,
      memory_id: memoryId,
      error: `Memory not found: ${memoryId}`,
    };
  }

  // 2. Decrypt
  const blobHex = existing.encryptedBlob.startsWith('0x')
    ? existing.encryptedBlob.slice(2)
    : existing.encryptedBlob;
  let plaintext: string;
  try {
    plaintext = deps.decryptBlob(blobHex);
  } catch (err) {
    return {
      success: false,
      memory_id: memoryId,
      error: `Failed to decrypt memory: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const extracted = extractV1Fields(plaintext);
  const current = readCurrent(extracted);

  // 3. Idempotent early-exit
  if (isNoop(current, nextValue)) {
    return {
      success: true,
      memory_id: memoryId,
      previous_value: String(current),
      new_value: String(nextValue),
      idempotent: true,
    };
  }

  // internal#573: refuse unless the fact is confirmed keyed (scheme 1). Before
  // the confirmation ask, any tag derivation and any UserOp.
  let scheme: number | 'removed' | null;
  try {
    scheme = await deps.fetchIndexScheme(memoryId);
  } catch (err) {
    // A read denial here is answered like one on the first read.
    return {
      success: false,
      memory_id: memoryId,
      error: refusalIn(err)
        ? `Nothing was changed. ${TOO_OLD}`
        : `Nothing was changed: the memory could not be read (${readFailureCause(err)}). Try again later.`,
    };
  }
  if (scheme === 'removed') {
    return { success: false, memory_id: memoryId, error: MEMORY_REMOVED_MSG };
  }
  if (scheme !== 1) {
    return {
      success: false,
      memory_id: memoryId,
      error: scheme === 0 ? INDEX_SCHEME_OLDER_MSG : INDEX_SCHEME_UNCONFIRMED_MSG,
      error_code: INDEX_SCHEME_UNCONFIRMED_CODE,
    };
  }

  // internal#778: changing a pinned memory needs the user's yes. Stop unless
  // the agent brings a confirm_token from an earlier ask (bound to this value).
  if (blobIsPinned(plaintext)) {
    const ask = pinConfirmation(
      opName === 'retype' ? 'retype' : 'set_scope',
      `${memoryId}|${String(nextValue)}`,
      confirm,
    );
    if (ask) return { success: false, memory_id: memoryId, ...ask };
  }

  // 4. Build new v1 blob with the override
  let newBlobPlain: string;
  const timestamp = publicDate(existing.createdAt, new Date().toISOString());
  try {
    const input = buildOverride(extracted, nextValue);
    newBlobPlain = buildV1ClaimBlob({ ...input, createdAt: input.createdAt ?? timestamp });
  } catch (err) {
    return {
      success: false,
      memory_id: memoryId,
      error: `Failed to build updated claim: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 5. Encrypt
  let newBlobHex: string;
  try {
    newBlobHex = deps.encryptBlob(newBlobPlain);
  } catch (err) {
    return {
      success: false,
      memory_id: memoryId,
      error: `Failed to encrypt updated claim: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 6. Regenerate trapdoors (text didn't change but we want fresh LSH for the
  //    new fact id so it's findable in recall).
  let trapdoors: { blindIndices: string[]; encryptedEmbedding?: string };
  try {
    trapdoors = await deps.generateIndices(extracted.text, (extracted.entities ?? []).map((e) => e.name).filter(Boolean), existing.encryptedEmbedding);
  } catch (err) {
    // A row written without tags would not be found again.
    return {
      success: false,
      memory_id: memoryId,
      error: `Nothing was changed: the search tags could not be made (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  // 7. Build tombstone + new payloads
  const tombstonePayload: FactPayloadMinimal = {
    id: memoryId,
    timestamp: new Date().toISOString(),
    owner: deps.owner,
    encryptedBlob: TOMBSTONE_BLOB_HEX,
    blindIndices: [],
    decayScore: 0,
    source: `mcp_${opName}`,
    contentFp: '',
    agentId: deps.sourceAgent,
  };

  const newFactId = crypto.randomUUID();
  const newPayload: FactPayloadMinimal = {
    id: newFactId,
    // The old row's public createdAt: the subgraph's "originally created" (#954).
    timestamp,
    owner: deps.owner,
    encryptedBlob: newBlobHex,
    blindIndices: trapdoors.blindIndices,
    decayScore: liveDecayScore(), // live fact = 1.0 (#789; was 0.85)
    source: `mcp_${opName}`,
    contentFp: deps.contentFingerprint(extracted.text),
    agentId: deps.sourceAgent,
    encryptedEmbedding: trapdoors.encryptedEmbedding,
  };

  const payloads = [encodeRecordKeyed(tombstonePayload), encodeRecordKeyed(newPayload)];

  // 8. Submit
  try {
    const { txHash, success } = await deps.submitBatch(payloads, {
      replaces: memoryId,
      records: [tombstonePayload, newPayload],
      blob: newBlobPlain,
    });
    if (!success) {
      return {
        success: false,
        memory_id: memoryId,
        previous_value: String(current),
        error: 'On-chain batch submission failed',
        tx_hash: txHash,
      };
    }
    try {
      deps.recordWrites?.([tombstonePayload, newPayload]);
    } catch {
      // the record is best-effort
    }
    // 9. Read-after-write — wait until the new fact id is indexed and
    //    active, OR the host's timeout elapses. On timeout, return success
    //    with `partial: true` so the agent surfaces "chain write submitted,
    //    indexer still propagating" instead of claiming the operation is
    //    fully visible.
    let indexed = true;
    if (deps.confirmIndexed) {
      try {
        indexed = await deps.confirmIndexed(newFactId, 'active');
      } catch {
        // Defensive: a confirm helper that throws does not invalidate the
        // chain write — fall through with `partial: true`.
        indexed = false;
      }
    }
    return {
      success: true,
      memory_id: memoryId,
      new_memory_id: newFactId,
      previous_value: String(current),
      new_value: String(nextValue),
      tx_hash: txHash,
      ...(indexed ? {} : { partial: true }),
    };
  } catch (err) {
    if (err instanceof MemoryBeingForgottenError) {
      return { success: false, memory_id: memoryId, previous_value: String(current), error: err.message };
    }
    rethrowIfQuota(err);
    logWriteError('Metadata batch submission failed', err);
    return {
      success: false,
      memory_id: memoryId,
      previous_value: String(current),
      error: `Failed to submit batch: ${shortErrorMessage(err)}`,
    };
  }
}

interface FactPayloadMinimal {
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

// ── Public entry point ───────────────────────────────────────────────────────

/**
 * Execute the retype operation: build a new v1 claim with `new_type` and
 * chain it over the original via `superseded_by`.
 */
export async function executeRetype(
  inputMemoryId: string,
  newType: MemoryTypeV1,
  deps: MetadataOpDeps,
  confirm?: PinConfirmInput,
): Promise<MetadataOpResult> {
  const own = ownPayloadIdOrRefusal(deps.owner, inputMemoryId);
  if (own.error) return { success: false, memory_id: inputMemoryId, error: own.error };
  const memoryId = own.id;
  return executeMetadataOp<MemoryTypeV1>(
    memoryId,
    deps,
    (e) => e.type,
    (cur, next) => cur === next,
    (e, next) => ({
      text: e.text,
      type: next,
      source: e.source,
      scope: e.scope,
      volatility: e.volatility,
      reasoning: e.reasoning,
      importance: e.importance,
      confidence: e.confidence,
      createdAt: e.createdAt,
      supersededBy: memoryId,
      ...carriedFields(e),
    }),
    newType,
    'retype',
    confirm,
  );
}

// ── Handler wrappers ─────────────────────────────────────────────────────────

export async function handleRetypeWithDeps(
  args: unknown,
  deps: MetadataOpDeps,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const validation = validateRetypeArgs(args);
  if (!validation.ok) return errorResponse(validation.error);
  const result = await executeRetype(validation.memoryId, validation.newType, deps, {
    token: (args as Record<string, unknown>).confirm_token,
  });
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

function errorResponse(error: string): { content: Array<{ type: string; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }] };
}
