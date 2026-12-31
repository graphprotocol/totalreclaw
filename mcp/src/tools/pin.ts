/** Pin/unpin tools for TotalReclaw MCP server — v1.1 taxonomy.
 *
 * As of core 2.1.1 / MCP 3.2.0 (2026-04-19) the pin/unpin operation emits
 * a canonical v1.1 MemoryClaimV1 JSON blob (schema_version "1.0", additive
 * `pin_status` field) wrapped in the outer protobuf at `version = 4`. The
 * prior behavior — emitting v0 short-key blobs — broke the v1 on-chain
 * contract (RC QA bug #2). v0 blobs continue to READ correctly via
 * parseBlobForPin's fallback, so mixed-version vaults stay uniform from the
 * user's point of view.
 */

import { readFailureCause } from '../subgraph/read-block.js';
import { TOO_OLD, refusalIn } from '../subgraph/refused.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveMemoryId } from './helpers.js';
import { buildV1ClaimBlob, publicDate, isV1RewriteBlob, readBlobUnified, storedCreatedAt, type PinStatus } from '../claims-helper.js';
import { findLoserClaimInDecisionLog } from '../decision-log-reader.js';
import { ownPayloadIdOrRefusal, toPayloadId } from '../subgraph/fact-ids.js';
import type {
  MemoryTypeV1,
  MemorySource,
  MemoryScope,
  MemoryVolatility,
  MemoryEntityV1,
} from '../v1-types.js';
import { LEGACY_TYPE_TO_V1 } from '../v1-types.js';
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
import { carriedFields, extractV1Fields } from './retype.js';
import { rethrowIfQuota, shortErrorMessage, logWriteError } from './write-errors.js';
import { pinConfirmation, pinConfirmTokenSchema, type PinConfirmInput, type PinConfirmationFields } from '../pin-confirm.js';

// Lazy-load WASM core (same pattern as claims-helper.ts)
// eslint-disable-next-line @typescript-eslint/no-var-requires
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  if (!_wasm) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    _wasm = require('@totalreclaw/core');
  }
  return _wasm!;
}

// ─── Slice 2f: feedback-log wiring ────────────────────────────────────────────
//
// The MCP server is one of three pin-tool implementations; all three append
// feedback entries to the SAME on-disk log (`~/.totalreclaw/feedback.jsonl`).
// Unlike the OpenClaw plugin, MCP does NOT run the weight-tuning loop — it has
// no digest-compile lifecycle hook and no LLM to compile against. A user who
// pins exclusively through Claude Desktop (MCP-only) will write feedback rows
// but those rows are only consumed when the same user next runs the plugin or
// Hermes against the same vault. Known gap — documented in CLAUDE.md.

/** Per-component score breakdown, mirroring Rust `ScoreComponents`. */
export interface ScoreComponents {
  confidence: number;
  corroboration: number;
  recency: number;
  validation: number;
  weighted_total: number;
}

/** Row format for `decisions.jsonl`, matching the plugin's shape. */
export interface DecisionLogEntry {
  ts: number;
  entity_id: string;
  new_claim_id: string;
  existing_claim_id: string;
  similarity: number;
  action: 'supersede_existing' | 'skip_new' | 'shadow';
  reason?: 'existing_pinned' | 'existing_wins' | 'new_wins';
  winner_score?: number;
  loser_score?: number;
  winner_components?: ScoreComponents;
  loser_components?: ScoreComponents;
  /**
   * Canonical Claim JSON of the loser (the fact that got tombstoned).
   * Populated on `supersede_existing` rows from Phase 2.1 onwards.
   * Used by the pin tool's recovery path — see `findLoserClaimInDecisionLog`
   * in `../decision-log-reader.ts`. Optional for backward compat with
   * pre-Phase-2.1 log rows.
   */
  loser_claim_json?: string;
  /** `loser_claim_json` encrypted with the vault key: what is on disk (#1020). */
  loser_claim_enc?: string;
  mode?: string;
}

/** A feedback log entry mirroring Rust `FeedbackEntry`. */
export interface FeedbackEntry {
  ts: number;
  claim_a_id: string;
  claim_b_id: string;
  formula_winner: 'a' | 'b';
  user_decision: 'pin_a' | 'pin_b' | 'pin_both' | 'unpin';
  winner_components: ScoreComponents;
  loser_components: ScoreComponents;
}

function resolveStateDir(): string {
  const override = process.env.TOTALRECLAW_STATE_DIR;
  if (override && override.length > 0) return override;
  return path.join(os.homedir(), '.totalreclaw');
}

function ensureStateDir(): string {
  const dir = resolveStateDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
  return dir;
}

export function decisionsLogPath(): string {
  return path.join(resolveStateDir(), 'decisions.jsonl');
}

export function feedbackLogPath(): string {
  return path.join(resolveStateDir(), 'feedback.jsonl');
}

/** Walk decisions.jsonl in reverse, find most recent supersede matching factId + role. */
export function findDecisionForPin(
  factId: string,
  role: 'loser' | 'winner',
  logContent: string,
  owner?: string,
): DecisionLogEntry | null {
  // Rows written on V2 before the payload-id rule may carry `<owner>:<id>`: accept both forms.
  const same = (rowId: string | undefined): boolean =>
    rowId === factId || (!!owner && !!rowId && typeof rowId === 'string' && toPayloadId(owner, rowId) === factId);
  if (!logContent || logContent.length === 0) return null;
  const lines = logContent.split('\n').filter((l) => l.length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    let entry: DecisionLogEntry;
    try {
      entry = JSON.parse(lines[i]) as DecisionLogEntry;
    } catch {
      continue;
    }
    if (entry.action !== 'supersede_existing') continue;
    if (!entry.winner_components || !entry.loser_components) continue;
    if (role === 'loser' && same(entry.existing_claim_id)) return entry;
    if (role === 'winner' && same(entry.new_claim_id)) return entry;
  }
  return null;
}

/** Build a FeedbackEntry from a matching decision row. */
export function buildFeedbackFromDecision(
  decision: DecisionLogEntry,
  action: 'pin_loser' | 'unpin_winner',
  nowUnixSeconds: number,
): FeedbackEntry | null {
  if (!decision.winner_components || !decision.loser_components) return null;
  return {
    ts: nowUnixSeconds,
    claim_a_id: decision.existing_claim_id,
    claim_b_id: decision.new_claim_id,
    formula_winner: 'b',
    user_decision: action === 'pin_loser' ? 'pin_a' : 'pin_b',
    winner_components: decision.winner_components,
    loser_components: decision.loser_components,
  };
}

/** Append a feedback entry via the WASM core helpers. Best-effort; never throws. */
export function appendFeedbackLog(entry: FeedbackEntry): void {
  try {
    const core = getWasm();
    const dir = ensureStateDir();
    const p = path.join(dir, 'feedback.jsonl');
    let existing = '';
    try {
      existing = fs.readFileSync(p, 'utf-8');
    } catch {
      existing = '';
    }
    const appended = core.appendFeedbackToJsonl(existing, JSON.stringify(entry));
    const rotated = core.rotateFeedbackLog(appended, BigInt(10_000));
    fs.writeFileSync(p, rotated, 'utf-8');
  } catch {
    // best-effort
  }
}

/**
 * On pin/unpin, consult decisions.jsonl and append a feedback row when the
 * user is overriding a prior auto-resolution. Returns the entry written (or
 * null for voluntary pins / missing components).
 */
export async function maybeWriteFeedbackForPin(
  factId: string,
  targetStatus: 'pinned' | 'active',
  nowUnixSeconds: number,
  owner?: string,
): Promise<FeedbackEntry | null> {
  let logContent = '';
  try {
    logContent = fs.readFileSync(decisionsLogPath(), 'utf-8');
  } catch {
    logContent = '';
  }
  const role: 'loser' | 'winner' = targetStatus === 'pinned' ? 'loser' : 'winner';
  const decision = findDecisionForPin(factId, role, logContent, owner);
  if (!decision) return null;
  const action = targetStatus === 'pinned' ? 'pin_loser' : 'unpin_winner';
  const entry = buildFeedbackFromDecision(decision, action, nowUnixSeconds);
  if (!entry) return null;
  appendFeedbackLog(entry);
  return entry;
}

// ─── Tool definitions ─────────────────────────────────────────────────────────

const PIN_DESCRIPTION =
  'Pin memory — nothing overrides/supersedes/auto-retracts. Ground truth.\n' +
  '\nINVOKE WHEN USER SAYS:\n' +
  '- "pin that" / "never forget this" / "always remember this"\n' +
  '- "this is definitely true even though I said X" (contradiction)\n' +
  '- "make sure this sticks" / "lock this in"\n' +
  '- "don\'t lose it"\n' +
  '\nDOES: fetches by fact_id, writes pin claim, tombstones original. Idempotent, on-chain.\n' +
  '\nWHEN NOT TO USE:\n' +
  '- no memory ID yet → totalreclaw_recall first\n' +
  '- storing new → totalreclaw_remember importance 9-10';

const UNPIN_DESCRIPTION =
  'Remove pin so auto-resolution can supersede/update again.\n' +
  '\nINVOKE WHEN USER SAYS:\n' +
  '- "unpin that" / "stop pinning that memory"\n' +
  '- "that was pinned by mistake"\n' +
  '- "let that one get overwritten if new info comes in"\n' +
  '\nDOES: flips pin → active via supersession. Takes fact_id. Idempotent. Propagates on-chain.\n' +
  '\nWHEN NOT TO USE:\n' +
  '- wants to DELETE → totalreclaw_forget\n' +
  '- wants to UPDATE → totalreclaw_remember new text (dedup handles it)';

export const pinToolDefinition = {
  name: 'totalreclaw_pin',
  description: PIN_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      memory_id: {
        type: 'string',
        description: 'The ID of the memory to pin (from a totalreclaw_recall result).',
      },
      // `fact_id` is the pre-v1 name, accepted everywhere as a back-compat alias.
      fact_id: {
        type: 'string',
        description: 'Back-compat alias for `memory_id`. Prefer `memory_id`.',
      },
      reason: {
        type: 'string',
        description: 'Optional human-readable reason for pinning (logged locally for tuning).',
      },
      expires_at: {
        type: 'string',
        description:
          'Optional ISO 8601 timestamp at which the pin should lapse. ' +
          'Not used yet: enforcement (auto-unpin after expiry) lives in a future revision.',
      },
    },
    // No `required`: the handler accepts either `memory_id` or its `fact_id`
    // alias and validates presence itself (mirrors totalreclaw_forget).
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

export const unpinToolDefinition = {
  name: 'totalreclaw_unpin',
  description: UNPIN_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      memory_id: {
        type: 'string',
        description: 'The ID of the memory to unpin (from a totalreclaw_recall result).',
      },
      fact_id: {
        type: 'string',
        description: 'Back-compat alias for `memory_id`. Prefer `memory_id`.',
      },
      confirm_token: pinConfirmTokenSchema,
    },
    // No `required`: handler accepts `memory_id` or its `fact_id` alias.
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

// ─── Status type + helpers ────────────────────────────────────────────────────

export type HumanStatus = 'active' | 'pinned' | 'superseded' | 'retracted' | 'contradicted';

const SHORT_TO_HUMAN: Record<string, HumanStatus> = {
  a: 'active',
  p: 'pinned',
  s: 'superseded',
  r: 'retracted',
  c: 'contradicted',
};

const HUMAN_TO_SHORT: Record<HumanStatus, string> = {
  active: 'a',
  pinned: 'p',
  superseded: 's',
  retracted: 'r',
  contradicted: 'c',
};

/** Parse a decrypted blob into a mutable claim object + current human status. */
interface ParsedBlob {
  claim: Record<string, unknown>;
  currentStatus: HumanStatus;
  isLegacy: boolean;
}

export function parseBlobForPin(decrypted: string): ParsedBlob {
  let decodedClaim: Record<string, unknown>;
  try {
    decodedClaim = JSON.parse(decrypted) as Record<string, unknown>;
  } catch {
    // Raw text — treat as a legacy fact with default metadata
    return {
      claim: buildCanonicalObjectFromLegacy(decrypted, {}),
      currentStatus: 'active',
      isLegacy: true,
    };
  }

  // v1.1+ payload: long-form `text` + `type` + schema_version "1.x".
  //
  // We detect pin status through the v1.1 `pin_status` field. The ParsedBlob
  // return shape is the legacy short-key projection so existing callers that
  // dereference `claim.t` / `claim.e` keep working — the actual REWRITE path
  // in executePinOperation uses `plaintext` directly (re-parsed via
  // projectToV1) so no data loss.
  if (isV1RewriteBlob(decodedClaim)) {
    const rawPin = typeof decodedClaim.pin_status === 'string' ? decodedClaim.pin_status : undefined;
    const human: HumanStatus = rawPin === 'pinned' ? 'pinned' : 'active';
    // Build a v0-shape projection for legacy callers (tests, etc) that inspect
    // `parsed.claim.t` / `parsed.claim.c`. Pin/unpin's rewrite path does NOT
    // use this projection — it re-parses the plaintext via projectToV1().
    const v1Type = String(decodedClaim.type);
    const shortCategory = ((): string => {
      const map: Record<string, string> = {
        claim: 'claim', preference: 'pref', directive: 'rule',
        commitment: 'goal', episode: 'epi', summary: 'sum',
      };
      return map[v1Type] ?? 'claim';
    })();
    const claimProjection: Record<string, unknown> = {
      t: decodedClaim.text,
      c: shortCategory,
      cf: typeof decodedClaim.confidence === 'number' ? decodedClaim.confidence : 0.85,
      i: typeof decodedClaim.importance === 'number' ? decodedClaim.importance : 5,
      sa: typeof decodedClaim.source === 'string' ? decodedClaim.source : 'mcp-server',
      ea: typeof decodedClaim.created_at === 'string' ? decodedClaim.created_at : new Date().toISOString(),
    };
    if (rawPin === 'pinned') claimProjection.st = 'p';
    return { claim: claimProjection, currentStatus: human, isLegacy: false };
  }

  // v0 canonical Claim — short keys present.
  if (typeof decodedClaim.t === 'string' && typeof decodedClaim.c === 'string') {
    const st = typeof decodedClaim.st === 'string' ? decodedClaim.st : 'a';
    const human = SHORT_TO_HUMAN[st] ?? 'active';
    // Deep clone so callers can mutate without touching caller copy
    const cloned = JSON.parse(JSON.stringify(decodedClaim)) as Record<string, unknown>;
    return { claim: cloned, currentStatus: human, isLegacy: false };
  }

  // Legacy {text, metadata: {importance: 0-1}} shape
  if (typeof decodedClaim.text === 'string') {
    const meta = (decodedClaim.metadata as Record<string, unknown>) ?? {};
    return {
      claim: buildCanonicalObjectFromLegacy(decodedClaim.text, meta),
      currentStatus: 'active',
      isLegacy: true,
    };
  }

  // Unknown shape — fall back to raw-text legacy path
  return {
    claim: buildCanonicalObjectFromLegacy(decrypted, {}),
    currentStatus: 'active',
    isLegacy: true,
  };
}

function buildCanonicalObjectFromLegacy(
  text: string,
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const typeStr = typeof meta.type === 'string' ? meta.type : 'fact';
  const TYPE_TO_CATEGORY: Record<string, string> = {
    fact: 'fact',
    preference: 'pref',
    decision: 'dec',
    episodic: 'epi',
    goal: 'goal',
    context: 'ctx',
    summary: 'sum',
  };
  const category = TYPE_TO_CATEGORY[typeStr] ?? 'fact';
  const impFloat = typeof meta.importance === 'number' ? meta.importance : 0.5;
  const importance = Math.max(1, Math.min(10, Math.round(impFloat * 10)));
  const source = typeof meta.source === 'string' ? meta.source : 'mcp_remember';
  const createdAt = typeof meta.created_at === 'string' ? meta.created_at : new Date().toISOString();
  return {
    t: text,
    c: category,
    cf: 0.85,
    i: importance,
    sa: source,
    ea: createdAt,
  };
}

// ─── v1 projection for pin/unpin rewrite ──────────────────────────────────────

/** Subset of v1 fields needed to drive `buildV1ClaimBlob`. */
interface V1Projection {
  text: string;
  type: MemoryTypeV1;
  source: MemorySource;
  scope?: MemoryScope;
  volatility?: MemoryVolatility;
  reasoning?: string;
  entities?: MemoryEntityV1[];
  importance?: number;
  confidence?: number;
}

/**
 * Project a decrypted blob (v1 or v0 / legacy) into a v1 shape suitable for
 * rebuilding via `buildV1ClaimBlob`. v1 blobs pass through their fields;
 * v0 / legacy blobs are UPGRADED via the spec's legacy-mapping table
 * (`fact|context|decision → claim`, `rule → directive`, `goal → commitment`).
 *
 * Mirrors `skill/plugin/pin.ts::projectToV1` — MCP + plugin produce the same
 * v1 JSON for identical source blobs (cross-client parity).
 */
function projectToV1(
  plaintext: string,
  parsed: ParsedBlob,
  defaultSourceAgent: string,
): V1Projection {
  // Fast path: try the unified reader. If the blob is v1 it returns the
  // full surface; if it's v0 / legacy it returns only `{text, importance,
  // category, metadata}` and we upgrade.
  const unified = readBlobUnified(plaintext);
  // `readBlobUnified` (recall, export) knows only "1.0"; a rewrite takes any 1.x.
  if (!unified.v1) {
    let blob: unknown;
    try {
      blob = JSON.parse(plaintext);
    } catch {
      blob = undefined;
    }
    if (isV1RewriteBlob(blob)) return extractV1Fields(plaintext);
  }
  if (unified.v1) {
    return {
      text: unified.text,
      type: unified.v1.type,
      source: unified.v1.source,
      scope: unified.v1.scope,
      volatility: unified.v1.volatility,
      reasoning: unified.v1.reasoning,
      entities: unified.v1.entities,
      importance: unified.importance,
      confidence: unified.v1.confidence,
    };
  }

  // v0 / legacy path — upgrade.
  const v0Category = parsed.claim.c;
  const v0TypeToken = ((): string => {
    if (typeof v0Category !== 'string') return 'fact';
    // Inverse of the v0 short-key → v0 type map.
    const CATEGORY_TO_V0_TYPE: Record<string, string> = {
      fact: 'fact',
      pref: 'preference',
      dec: 'decision',
      epi: 'episodic',
      goal: 'goal',
      ctx: 'context',
      sum: 'summary',
      rule: 'rule',
      ent: 'fact', // entity records don't round-trip; fall back
      dig: 'summary',
      claim: 'claim',
    };
    return CATEGORY_TO_V0_TYPE[v0Category] ?? 'fact';
  })();
  const v1Type: MemoryTypeV1 =
    (LEGACY_TYPE_TO_V1[v0TypeToken] as MemoryTypeV1 | undefined) ?? 'claim';

  // Heuristic: upgrade v0 `sa` (source agent) → v1 MemorySource.
  // Legacy blobs don't carry real provenance; default "user-inferred" matches
  // the core's Tier 1 fallback weight policy.
  const sa = typeof parsed.claim.sa === 'string' ? (parsed.claim.sa as string) : defaultSourceAgent;
  let v1Source: MemorySource = 'user-inferred';
  const saLower = sa.toLowerCase();
  if (saLower.includes('derived') || saLower.includes('digest') || saLower.includes('consolidat')) {
    v1Source = 'derived';
  } else if (saLower.includes('assistant')) {
    v1Source = 'assistant';
  } else if (saLower.includes('extern') || saLower.includes('mem0') || saLower.includes('import')) {
    v1Source = 'external';
  }

  const text = typeof parsed.claim.t === 'string' ? (parsed.claim.t as string) : unified.text;
  const importance = typeof parsed.claim.i === 'number' ? (parsed.claim.i as number) : unified.importance;

  // Map v0 short-key entities → v1 entity shape when present.
  const rawEntities = Array.isArray(parsed.claim.e) ? parsed.claim.e : [];
  const entities: MemoryEntityV1[] | undefined = rawEntities.length > 0
    ? rawEntities
        .map((e: unknown) => {
          if (!e || typeof e !== 'object') return null;
          const entity = e as Record<string, unknown>;
          const name = typeof entity.n === 'string' ? entity.n : '';
          const entType = typeof entity.tp === 'string' ? (entity.tp as string) : 'concept';
          if (!name) return null;
          const out: MemoryEntityV1 = {
            name,
            type: entType as MemoryEntityV1['type'],
          };
          if (typeof entity.r === 'string' && entity.r.length > 0) out.role = entity.r;
          return out;
        })
        .filter((x): x is MemoryEntityV1 => x !== null)
    : undefined;

  return {
    text,
    type: v1Type,
    source: v1Source,
    importance,
    confidence: typeof parsed.claim.cf === 'number' ? (parsed.claim.cf as number) : undefined,
    entities,
  };
}

// ─── Pure core: executePinOperation ──────────────────────────────────────────

export interface PinOpDeps {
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
  /**
   * internal#573 guard: the keyed-index scheme of the target fact (1 = keyed),
   * or `null` when it cannot be confirmed (missing fact, owner mismatch,
   * GraphQL error, malformed body, relay error). Facts this process wrote
   * resolve to 1 without a query. A read block throws `RelayReadBlocked`.
   * Required, so every harness has to choose a value.
   */
  fetchIndexScheme: (factId: string) => Promise<number | 'removed' | null>;
  /** The v2 fingerprint of a claim's text, for its rewritten row. */
  contentFingerprint: (text: string) => string;
  /**
   * Regenerate blind indices + encrypted embedding for the pinned claim.
   * The new fact needs trapdoors pointing to its content so trapdoor-based
   * recall still finds pinned claims after the old fact is tombstoned.
   * The embedding is absent when the model fails. When the tags cannot be made it
   * throws, and the caller changes nothing.
   */
  generateIndices: (text: string, entityNames: string[], storedEmbedding?: string | null) => Promise<{
    blindIndices: string[];
    encryptedEmbedding?: string;
  }>;
  /**
   * Optional read-after-write hook. Called after submitBatch returns success;
   * polls the subgraph for the new fact id. Returning `false` causes the
   * result to surface `partial: true`. When undefined, the op skips the wait.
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

export interface PinOpResult extends Partial<PinConfirmationFields> {
  success: boolean;
  fact_id: string;
  new_fact_id?: string;
  previous_status?: HumanStatus;
  new_status?: HumanStatus;
  idempotent?: boolean;
  tx_hash?: string;
  reason?: string;
  error?: string;
  error_code?: typeof INDEX_SCHEME_UNCONFIRMED_CODE;
  /**
   * On-chain pin/unpin succeeded but the subgraph indexer hasn't confirmed
   * the new fact id within the timeout window. `tx_hash` is observable on
   * the explorer; a follow-up recall/export may briefly show stale state.
   */
  partial?: boolean;
}

/**
 * Execute a pin or unpin operation on a single fact.
 *
 * Semantics (Phase 2 §P2-4): the subgraph is append-only, so a status change
 * requires writing a new fact with the updated status and tombstoning the old
 * one. The new fact's `supersedes` field points to the old fact id, forming a
 * cross-device-visible supersession chain.
 *
 * Idempotent: pinning an already-pinned claim (or unpinning a non-pinned one)
 * returns success with `idempotent: true` and no on-chain write.
 */
export async function executePinOperation(
  inputFactId: string,
  targetStatus: 'pinned' | 'active',
  deps: PinOpDeps,
  reason?: string,
  confirm?: PinConfirmInput,
): Promise<PinOpResult> {
  // 0. The payload id, from either form (DataEdge V1 and V2). Another
  // account's id is refused before anything is read or written.
  const own = ownPayloadIdOrRefusal(deps.owner, inputFactId);
  if (own.error) return { success: false, fact_id: inputFactId, error: own.error };
  const factId = own.id;

  // 1. Fetch the existing fact
  let existing: SubgraphSearchFact | null;
  try {
    existing = await deps.fetchFactById(factId);
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: refusalIn(err)
        ? `Nothing was changed. ${TOO_OLD}`
        : `Nothing was changed: the memory could not be read (${readFailureCause(err)}). Try again later.`,
    };
  }
  if (!existing) {
    return {
      success: false,
      fact_id: factId,
      error: `Fact not found: ${factId}`,
    };
  }

  // 2. Decrypt + parse current status
  const blobHex = existing.encryptedBlob.startsWith('0x')
    ? existing.encryptedBlob.slice(2)
    : existing.encryptedBlob;
  let plaintext: string;
  let recoveredFromDecisionLog = false;
  try {
    plaintext = deps.decryptBlob(blobHex);
  } catch (err) {
    // Phase 2.1 recovery path: if the on-chain blob is a tombstone (1-byte
    // `0x00` written by an auto-resolved supersede — or by a prior forget on
    // another client), the cipher will fail because the ciphertext is shorter
    // than the auth tag. Fall back to the canonical Claim JSON stashed in
    // `decisions.jsonl` at supersede time.
    //
    // Without this fallback, a cross-client flow like "pin in OpenClaw →
    // forget in MCP → re-pin in MCP" cannot recover: MCP has no way to read
    // the pre-tombstone claim. Mirrors the plugin's recovery path at
    // `skill/plugin/pin.ts:277` so behavior is consistent across clients.
    const errMsg = err instanceof Error ? err.message : String(err);
    const looksLikeTombstone =
      blobHex === '00' ||
      blobHex === '' ||
      errMsg.includes('Encrypted data too short') ||
      errMsg.includes('too short') ||
      errMsg.includes('Cipher');
    if (!looksLikeTombstone) {
      return {
        success: false,
        fact_id: factId,
        error: `Failed to decrypt fact: ${errMsg}`,
      };
    }
    const recovered = findLoserClaimInDecisionLog(factId, deps.owner, (enc) =>
      deps.decryptBlob(Buffer.from(enc, 'base64').toString('hex')),
    );
    if (!recovered) {
      return {
        success: false,
        fact_id: factId,
        error:
          `Failed to decrypt fact and no recovery row in decisions.jsonl: ${errMsg}. ` +
          'The fact may have been tombstoned by an auto-resolution that predates Phase 2.1 ' +
          '(when loser_claim_json was added to the decision log), or by a client that ' +
          'did not write to the shared state dir.',
      };
    }
    plaintext = recovered;
    recoveredFromDecisionLog = true;
  }

  const parsed = parseBlobForPin(plaintext);
  // Recovered claims always represent a fact the user is trying to override —
  // never short-circuit the operation as idempotent. The `st` field on the
  // recovered loser reflects the state at supersede time (typically active),
  // not the state now; drop it so the targetStatus check below produces a
  // real on-chain write. Mirrors `skill/plugin/pin.ts:325`.
  if (recoveredFromDecisionLog) {
    parsed.currentStatus = 'active';
  }

  // 3. Idempotent early-exit
  if (parsed.currentStatus === targetStatus) {
    return {
      success: true,
      fact_id: factId,
      previous_status: parsed.currentStatus,
      new_status: targetStatus,
      idempotent: true,
      reason,
    };
  }

  // internal#573: refuse unless the fact is confirmed keyed (scheme 1). Before
  // the confirmation ask, any tag derivation and any feedback write or UserOp.
  let scheme: number | 'removed' | null;
  try {
    scheme = await deps.fetchIndexScheme(factId);
  } catch (err) {
    // A read denial here is answered like one on the first read.
    return {
      success: false,
      fact_id: factId,
      error: refusalIn(err)
        ? `Nothing was changed. ${TOO_OLD}`
        : `Nothing was changed: the memory could not be read (${readFailureCause(err)}). Try again later.`,
    };
  }
  if (scheme === 'removed') {
    return { success: false, fact_id: factId, error: MEMORY_REMOVED_MSG };
  }
  if (scheme !== 1) {
    return {
      success: false,
      fact_id: factId,
      previous_status: parsed.currentStatus,
      error: scheme === 0 ? INDEX_SCHEME_OLDER_MSG : INDEX_SCHEME_UNCONFIRMED_MSG,
      error_code: INDEX_SCHEME_UNCONFIRMED_CODE,
    };
  }

  // internal#778: unpinning is the user's call. Stop on a pinned fact unless
  // the agent brings a confirm_token from an earlier ask.
  if (targetStatus === 'active' && parsed.currentStatus === 'pinned') {
    const ask = pinConfirmation('unpin', factId, confirm);
    if (ask) {
      return { success: false, fact_id: factId, previous_status: parsed.currentStatus, ...ask };
    }
  }

  // 4. Build the new canonical v1.1 claim with pin_status + superseded_by link.
  //
  // The new blob is ALWAYS v1.1 shaped (schema_version "1.0", pin_status
  // present) regardless of the source blob format. v0 sources are upgraded
  // to v1 on the pin path (category → type, sa heuristic → MemorySource);
  // v1 sources round-trip their metadata (source, scope, reasoning,
  // entities, volatility).
  const pinStatus: PinStatus = targetStatus === 'pinned' ? 'pinned' : 'unpinned';
  const newFactId = crypto.randomUUID();

  const v1View = projectToV1(plaintext, parsed, deps.sourceAgent);

  const timestamp = publicDate(existing.createdAt, new Date().toISOString());

  let canonicalJson: string;
  try {
    canonicalJson = buildV1ClaimBlob({
      id: newFactId,
      text: v1View.text,
      type: v1View.type,
      source: v1View.source,
      scope: v1View.scope,
      volatility: v1View.volatility,
      reasoning: v1View.reasoning,
      entities: v1View.entities,
      importance: v1View.importance,
      confidence: v1View.confidence,
      // The blob keeps its own date, whatever its shape (#954).
      createdAt: storedCreatedAt(plaintext) ?? timestamp,
      supersededBy: factId,
      // Keep expiry, provenance metadata, agent_name and embedding model across the rewrite (same as retype / set_scope).
      ...(({ expiresAt, metadata, agentName, embeddingModelId }) => ({ expiresAt, metadata, agentName, embeddingModelId }))(
        carriedFields(extractV1Fields(plaintext)),
      ),
      pinStatus,
    });
  } catch (err) {
    return {
      success: false,
      fact_id: factId,
      error: `Failed to build v1 claim blob: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // 5. Encrypt the new blob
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

  // 5b. Regenerate trapdoors so the new fact is findable by the same text.
  const entityNames: string[] = v1View.entities
    ? v1View.entities.map((e) => e.name).filter((n): n is string => typeof n === 'string' && n.length > 0)
    : [];
  let regenerated: { blindIndices: string[]; encryptedEmbedding?: string };
  try {
    regenerated = await deps.generateIndices(v1View.text, entityNames, existing.encryptedEmbedding);
  } catch (err) {
    // A row written without tags would not be found again.
    return {
      success: false,
      fact_id: factId,
      error: `Nothing was changed: the search tags could not be made (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  // 6. Build tombstone + new protobuf payloads.
  // Core's keyed encoder writes both rows: outer version 4 and field 14.
  const tombstonePayload: FactPayloadMinimal = {
    id: factId,
    timestamp: new Date().toISOString(),
    owner: deps.owner,
    encryptedBlob: TOMBSTONE_BLOB_HEX,
    blindIndices: [],
    decayScore: 0,
    source: targetStatus === 'pinned' ? 'mcp_pin' : 'mcp_unpin',
    contentFp: '',
    agentId: deps.sourceAgent,
  };

  const newPayload: FactPayloadMinimal = {
    id: newFactId,
    // The old row's public createdAt: the subgraph's "originally created" (#954).
    timestamp,
    owner: deps.owner,
    encryptedBlob: newBlobHex,
    blindIndices: regenerated.blindIndices,
    decayScore: liveDecayScore(), // live fact = 1.0 (pins and unpins alike)
    source: targetStatus === 'pinned' ? 'mcp_pin' : 'mcp_unpin',
    contentFp: deps.contentFingerprint(v1View.text),
    agentId: deps.sourceAgent,
    encryptedEmbedding: regenerated.encryptedEmbedding,
  };

  const payloads = [encodeRecordKeyed(tombstonePayload), encodeRecordKeyed(newPayload)];

  // 6b. Slice 2f: if this pin/unpin overrides a prior auto-resolution, append
  // a counterexample to feedback.jsonl. MCP does NOT run the weight-tuning
  // loop itself (no digest-compile hook) — the next plugin / Hermes digest
  // compile on the same vault consumes these entries.
  try {
    await maybeWriteFeedbackForPin(factId, targetStatus, Math.floor(Date.now() / 1000), deps.owner);
  } catch {
    // Feedback wiring is never fatal.
  }

  // 7. Submit both in a single batch UserOp
  try {
    const { txHash, success } = await deps.submitBatch(payloads, {
      replaces: factId,
      records: [tombstonePayload, newPayload],
      blob: canonicalJson,
    });
    if (!success) {
      return {
        success: false,
        fact_id: factId,
        previous_status: parsed.currentStatus,
        error: 'On-chain batch submission failed',
        tx_hash: txHash,
      };
    }
    try {
      deps.recordWrites?.([tombstonePayload, newPayload]);
    } catch {
      // the record is best-effort
    }
    // 8. Read-after-write — wait for the subgraph to index the new fact id
    //    before returning success. On timeout we still claim success (chain
    //    write IS acknowledged) but flag `partial: true` so callers can
    //    explain that recall/export may briefly surface stale state.
    let indexed = true;
    if (deps.confirmIndexed) {
      try {
        indexed = await deps.confirmIndexed(newFactId, 'active');
      } catch {
        indexed = false;
      }
    }
    return {
      success: true,
      fact_id: factId,
      new_fact_id: newFactId,
      previous_status: parsed.currentStatus,
      new_status: targetStatus,
      tx_hash: txHash,
      reason,
      ...(indexed ? {} : { partial: true }),
    };
  } catch (err) {
    if (err instanceof MemoryBeingForgottenError) {
      return { success: false, fact_id: factId, previous_status: parsed.currentStatus, error: err.message };
    }
    rethrowIfQuota(err);
    logWriteError('Pin batch submission failed', err);
    return {
      success: false,
      fact_id: factId,
      previous_status: parsed.currentStatus,
      error: `Failed to submit pin batch: ${shortErrorMessage(err)}`,
    };
  }
}

/** Minimal FactPayload type mirror — kept local so pin.ts doesn't re-export subgraph store internals. */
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

interface ValidArgs {
  ok: boolean;
  factId: string;
  reason?: string;
  error: string;
}

function validatePinArgs(args: unknown): ValidArgs {
  // Canonical `memory_id`, with `fact_id` accepted as a back-compat alias, via
  // the shared resolver (see tools/helpers.ts).
  const resolved = resolveMemoryId(args);
  if (!resolved.ok) {
    return { ok: false, factId: '', error: resolved.error };
  }
  const record = args as Record<string, unknown>;
  const reason = typeof record.reason === 'string' ? record.reason : undefined;
  return { ok: true, factId: resolved.memoryId, reason, error: '' };
}

/** Dispatch helper for callers that already hold PinOpDeps (used by index.ts subgraph path). */
export async function handlePinSubgraphWithDeps(
  args: unknown,
  deps: PinOpDeps,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const validation = validatePinArgs(args);
  if (!validation.ok) return errorResponse(validation.error);
  const result = await executePinOperation(validation.factId, 'pinned', deps, validation.reason);
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

export async function handleUnpinSubgraphWithDeps(
  args: unknown,
  deps: PinOpDeps,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const validation = validatePinArgs(args);
  if (!validation.ok) return errorResponse(validation.error);
  const result = await executePinOperation(validation.factId, 'active', deps, validation.reason, {
    token: (args as Record<string, unknown>).confirm_token,
  });
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

function errorResponse(error: string): { content: Array<{ type: string; text: string }> } {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ success: false, error }),
      },
    ],
  };
}
