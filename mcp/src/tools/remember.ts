import { TotalReclaw, FactMetadata, RerankedResult } from '@totalreclaw/client';
import type { ToolContext } from './types.js';
import { toolError } from './helpers.js';
import { parseAllowSensitive, screenExplicit } from '../pii.js';
import { SENSITIVE_PARAM_SCHEMA } from '../sensitive-schema.js';
import {
  REMEMBER_TOOL_DESCRIPTION,
} from '../prompts.js';
import {
  getStoreDedupThreshold,
  STORE_DEDUP_MAX_CANDIDATES,
} from '../consolidation.js';
import {
  decideExplicitWrite,
  gateStopResult,
  isGateStopAction,
  normalizeForce,
  normalizeReplaces,
  pinnedReplaceResult,
  replacesNotFoundResult,
  rememberInputError,
  type GateCandidate,
  type GateDecision,
} from '../remember-gate.js';
import { VALID_MEMORY_TYPES, type MemoryType } from '../memory-types.js';
import {
  VALID_MEMORY_TYPES_V1,
  VALID_MEMORY_SCOPES,
  type MemoryTypeV1,
  type MemoryScope,
  type MemorySource,
  LEGACY_TYPE_TO_V1,
  isValidMemoryTypeV1,
  isValidMemoryScope,
} from '../v1-types.js';

// ── Single-fact input (backward compat) ──────────────────────────────────────

export interface RememberInputSingle {
  fact: string;
  importance?: number;
  /** Keep both facts on a possible_duplicate. */
  force?: boolean;
  /** Id of the stored fact this one updates. */
  replaces?: string;
  metadata?: {
    type?: string;
    expires_at?: string;
  };
}

// ── Batch-fact input (new) ───────────────────────────────────────────────────

export interface BatchFact {
  text: string;
  importance?: number;
  type?: MemoryType | MemoryTypeV1;
  /** v1 scope axis — life-domain tag. */
  scope?: MemoryScope;
  /** v1 reasoning field for decision-style claims. */
  reasoning?: string;
  /** Keep both facts on a possible_duplicate. */
  force?: boolean;
  /** Id of the stored fact this one updates. */
  replaces?: string;
}

export interface RememberInputBatch {
  facts: BatchFact[];
}

// ── Union type for the handler ───────────────────────────────────────────────

export type RememberInput = RememberInputSingle | RememberInputBatch;

export interface RememberOutput {
  success: boolean;
  fact_id: string;
  was_duplicate: boolean;
  action:
    | 'created'
    | 'updated'
    | 'skipped'
    | 'replaced'
    | 'already_stored'
    | 'possible_duplicate'
    | 'confirmation_required';
  superseded_id?: string;
  /** `replaces` result: the id of the memory that was replaced. */
  replaced_fact_id?: string;
  /** Gate stops (already_stored / possible_duplicate) and replaces errors add more fields. */
  [extra: string]: unknown;
}

export interface BatchRememberOutput {
  success: boolean;
  results: RememberOutput[];
  total: number;
  created: number;
  skipped: number;
  dedup_skipped?: number;
  dedup_superseded?: number;
  possible_duplicates?: number;
  replaced?: number;
}

// Union of legacy v0 types + v1 types. The tool accepts both so host agents
// migrating from older MCP versions keep working; the managed-service write
// path normalizes to v1 via LEGACY_TYPE_TO_V1 before encrypting.
const ACCEPTED_TYPE_ENUM = Array.from(
  new Set<string>([...VALID_MEMORY_TYPES, ...VALID_MEMORY_TYPES_V1]),
);

export const rememberToolDefinition = {
  name: 'totalreclaw_remember',
  description: REMEMBER_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      fact: {
        type: 'string',
        description: 'A single fact to remember (atomic, concise). Use this OR the facts array.',
      },
      facts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: {
              type: 'string',
              description: 'The atomic fact text',
            },
            importance: {
              type: 'number',
              minimum: 1,
              maximum: 10,
              description: 'Importance score 1-10',
            },
            type: {
              type: 'string',
              enum: ACCEPTED_TYPE_ENUM,
              description:
                'Memory taxonomy v1 type. One of: claim, preference, directive, commitment, episode, summary. ' +
                'Boundary tests: claim = assertive state-of-world ("lives in Lisbon", "chose PostgreSQL"). ' +
                'preference = expressive taste ("likes dark mode", "prefers coffee over tea"). ' +
                'directive = imperative rule the user wants enforced ("always check d.get(errors)", "never rm -rf the state dir without stopping gateway"). ' +
                'commitment = future intent ("will ship v2 Friday", "planning to migrate to Postgres"). ' +
                'episode = notable past event ("deployed v1.0 on March 15", "had surgery last summer"). ' +
                'summary = session synthesis (only for debrief pipelines). ' +
                'Legacy v0 types (fact, context, decision, rule, goal, episodic) are still accepted and auto-mapped.',
            },
            scope: {
              type: 'string',
              enum: [...VALID_MEMORY_SCOPES],
              description:
                'Life-domain scope. One of: work, personal, health, family, creative, finance, misc, unspecified. ' +
                'Optional — defaults to "unspecified".',
            },
            reasoning: {
              type: 'string',
              description:
                'Optional "why" clause for decision-style claims. Populate when the user expresses a decision with rationale: text="Chose PostgreSQL for the analytics store", reasoning="data is relational and needs ACID guarantees".',
            },
            force: {
              type: 'boolean',
              description: 'Keep both facts. Set true only after a possible_duplicate result, when the new text is a separate fact from the similar memory it named.',
            },
            replaces: {
              type: 'string',
              description: 'Id of a stored memory this one updates (from a possible_duplicate result or a totalreclaw_recall result). The new text is stored and the old memory is replaced. If the old memory is pinned, the result is confirmation_required with a confirm_token: ask the user, then call again with the same arguments and that confirm_token. In managed mode the new memory is pinned too. Tell the user what you replaced.',
            },
          },
          required: ['text'],
        },
        description: 'Array of facts to store in a single call (preferred for multiple facts)',
      },
      importance: {
        type: 'number',
        minimum: 1,
        maximum: 10,
        default: 5,
        description: 'Importance score 1-10 (only for single-fact mode)',
      },
      scope: {
        type: 'string',
        enum: [...VALID_MEMORY_SCOPES],
        description:
          'Life-domain scope (single-fact mode). One of: work, personal, health, family, creative, finance, misc, unspecified.',
      },
      reasoning: {
        type: 'string',
        description:
          'Optional "why" clause for decision-style claims (single-fact mode). See facts[].reasoning.',
      },
      force: {
        type: 'boolean',
        description: 'Keep both facts. Set true only after a possible_duplicate result, when the new text is a separate fact from the similar memory it named.',
      },
      replaces: {
        type: 'string',
        description: 'Id of a stored memory this one updates (from a possible_duplicate result or a totalreclaw_recall result). The new text is stored and the old memory is replaced. If the old memory is pinned, the result is confirmation_required with a confirm_token: ask the user, then call again with the same arguments and that confirm_token. In managed mode the new memory is pinned too. Tell the user what you replaced.',
      },
      ...SENSITIVE_PARAM_SCHEMA,
      metadata: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ACCEPTED_TYPE_ENUM,
          },
          scope: {
            type: 'string',
            enum: [...VALID_MEMORY_SCOPES],
          },
          reasoning: { type: 'string' },
          expires_at: {
            type: 'string',
            description: 'ISO timestamp for time-limited facts',
          },
        },
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  },
};

/**
 * Normalize any accepted `type` value (v1 or legacy v0) to the v1 enum.
 *
 * Returns `'claim'` when the input is missing, unknown, or is a plain string.
 * The MCP host agent typically doesn't know whether it's on a v1 or v0 vault,
 * so we accept both and normalize here — the inner encrypted blob is always
 * written as v1 on the managed service path.
 */
export function normalizeTypeToV1(raw: unknown): MemoryTypeV1 {
  if (typeof raw !== 'string') return 'claim';
  const trimmed = raw.trim().toLowerCase();
  if (isValidMemoryTypeV1(trimmed)) return trimmed;
  if (trimmed in LEGACY_TYPE_TO_V1) return LEGACY_TYPE_TO_V1[trimmed];
  return 'claim';
}

/** Narrow an unknown arg into a {@link MemoryScope} (defaulting to unspecified). */
export function normalizeScope(raw: unknown): MemoryScope {
  if (isValidMemoryScope(raw)) return raw;
  return 'unspecified';
}

// Notify callback type for cache invalidation
export type OnRememberCallback = () => void;

let _onRememberCallback: OnRememberCallback | null = null;

export function setOnRememberCallback(cb: OnRememberCallback): void {
  _onRememberCallback = cb;
}

// Store-time dedup is always ON in v1.
// TOTALRECLAW_STORE_DEDUP user-facing toggle was removed.
const STORE_DEDUP_ENABLED = true;

// ── Internal: store-time gate in HTTP mode ────────────────────────────────────

/** Pin marker on a self-hosted fact. The self-hosted client has no pin tool yet; this keeps the check ready for one. */
function httpFactIsPinned(r: RerankedResult): boolean {
  const tags = r.fact.metadata?.tags ?? [];
  return tags.includes('pinned') || tags.includes('status:pinned');
}

/**
 * Recall the stored facts closest to the new text. Fail-open: an empty list
 * means "no known duplicates" (store rather than lose the fact).
 */
async function recallCandidatesHTTP(client: TotalReclaw, factText: string): Promise<RerankedResult[]> {
  try {
    return await client.recall(factText, STORE_DEDUP_MAX_CANDIDATES);
  } catch {
    return [];
  }
}

/**
 * Explicit-remember decision in HTTP mode.
 *
 * The self-hosted client embeds the new text internally and does not expose
 * the vector, so core `decideWrite` runs without an embedding (exact match
 * only) and the near-duplicate test is the reranker's own query-vs-fact
 * cosine (`vectorScore >= threshold`). There is no contained rule here.
 * `force` keeps both facts, so only an exact duplicate stops the write.
 */
function decideHttpWrite(
  text: string,
  results: RerankedResult[],
  force: boolean,
  excludeId: string | undefined,
): GateDecision {
  const candidates: GateCandidate[] = results.map((r) => ({
    id: r.fact.id,
    text: r.fact.text,
    embedding: null,
    pinned: httpFactIsPinned(r),
  }));
  const decision = decideExplicitWrite({ text, embedding: null, candidates, force, excludeId });
  if (decision.action !== 'store' || force) return decision;

  const threshold = getStoreDedupThreshold();
  let best: { r: RerankedResult; similarity: number } | null = null;
  for (const r of results) {
    if (r.fact.id === excludeId) continue;
    if (r.vectorScore >= threshold && (!best || r.vectorScore > best.similarity)) {
      best = { r, similarity: r.vectorScore };
    }
  }
  if (!best) return decision;
  return {
    action: 'confirm',
    match: {
      fact_id: best.r.fact.id,
      text: best.r.fact.text,
      kind: 'near_duplicate',
      similarity: best.similarity,
      pinned: httpFactIsPinned(best.r),
    },
  };
}

// ── Internal: store a single fact with the gate ───────────────────────────────

/** Options for {@link storeSingleFact}. */
interface StoreSingleFactOptions {
  text: string;
  importance: number;
  /** Memory type token (v1 or legacy v0); normalized downstream. */
  type?: string;
  expiresAt?: string;
  scope?: string;
  reasoning?: string;
  /** Keep both facts on a near duplicate. */
  force?: boolean;
  /** Id of the stored fact this one updates. */
  replaces?: string;
  /** `confirm_token` for a pinned `replaces` target. */
  confirmToken?: unknown;
}

async function storeSingleFact(
  client: TotalReclaw,
  opts: StoreSingleFactOptions,
): Promise<RememberOutput> {
  const {
    text,
    importance,
    type: factType,
    expiresAt,
    scope,
    reasoning,
    force = false,
    replaces,
  } = opts;

  if (STORE_DEDUP_ENABLED) {
    const recalled = await recallCandidatesHTTP(client, text);

    if (replaces) {
      // The self-hosted client has no by-id lookup, so the id must be among the
      // facts this user's own recall returns for the new text.
      const target = recalled.find((r) => r.fact.id === replaces);
      if (!target) {
        return {
          success: false,
          fact_id: '',
          was_duplicate: false,
          action: 'skipped',
          replaces,
          error:
            'The memory named by replaces was not among the memories closest to this text, so nothing was written. ' +
            'Retry without replaces, then call totalreclaw_forget with that id if the old memory is now wrong.',
        };
      }
      const ask = pinnedReplaceResult(() => httpFactIsPinned(target), replaces, text, { token: opts.confirmToken });
      if (ask) return { ...(ask as unknown as RememberOutput), was_duplicate: false };
    }

    const decision = decideHttpWrite(text, recalled, force, replaces);
    const stop = gateStopResult(decision);
    if (stop) {
      console.error(
        `Store-time gate: ${String(stop.action)} ` +
          `(existing=${String(stop.existing_fact_id)}, match=${String(stop.match)}, sim=${String(stop.similarity)})`,
      );
      return { ...(stop as unknown as RememberOutput), was_duplicate: true };
    }
  } else if (replaces) {
    return { ...(replacesNotFoundResult(replaces, 'missing') as unknown as RememberOutput), was_duplicate: false };
  }

  // v1 tool fields are forwarded via metadata.tags so the self-hosted path
  // retains enough info to surface them in recall (HTTP mode doesn't yet write
  // the v1 blob — managed-service path does; see handleRememberSubgraph).
  const tags: string[] = [];
  if (factType) tags.push(factType);
  if (scope && scope !== 'unspecified') tags.push(`scope:${scope}`);
  if (reasoning && reasoning.trim().length > 0) tags.push(`reasoning:${reasoning.trim().slice(0, 128)}`);

  const metadata: FactMetadata = {
    importance: importance / 10,
    source: 'mcp_remember',
    tags,
  };

  if (expiresAt) {
    metadata.timestamp = new Date(expiresAt);
  }

  const factId = await client.remember(text.trim(), metadata);

  // `replaces`: store first, then forget the old fact. A failed forget leaves
  // both facts (nothing is lost) and says so.
  if (replaces) {
    try {
      await client.forget(replaces);
      return { success: true, fact_id: factId, was_duplicate: true, action: 'replaced', replaced_fact_id: replaces };
    } catch {
      console.error(`Replace: stored the new fact but failed to forget ${replaces}`);
      return {
        success: true,
        fact_id: factId,
        was_duplicate: false,
        action: 'created',
        error: `The new memory was stored, but the old memory ${replaces} could not be removed. Call totalreclaw_forget with memory_id="${replaces}" to remove it.`,
      };
    }
  }

  return {
    success: true,
    fact_id: factId,
    was_duplicate: false,
    action: 'created',
  };
}

// ── Handler ──────────────────────────────────────────────────────────────────

export async function handleRemember(
  ctx: ToolContext,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const client = ctx.client as TotalReclaw;
  const input = args as Record<string, unknown>;

  const inputError = rememberInputError(input);
  if (inputError) return toolError(inputError);

  // Determine if this is batch or single mode
  const isBatch = Array.isArray(input?.facts) && (input.facts as unknown[]).length > 0;
  const isSingle = typeof input?.fact === 'string';

  if (!isBatch && !isSingle) {
    return toolError('Invalid input: provide either a "fact" string or a "facts" array');
  }

  const allowSensitive = parseAllowSensitive(input?.allow_sensitive);
  const confirmToken = input?.confirm_token;

  // ── Batch mode ─────────────────────────────────────────────────────────────
  if (isBatch) {
    const factsArray = input.facts as BatchFact[];
    const results: RememberOutput[] = [];
    let created = 0;
    let skipped = 0;
    let dedupSkipped = 0;
    let possibleDuplicates = 0;
    let replaced = 0;

    for (const f of factsArray) {
      if (!f.text || typeof f.text !== 'string' || f.text.trim().length === 0) {
        results.push({
          success: false,
          fact_id: '',
          was_duplicate: false,
          action: 'skipped',
        });
        skipped++;
        continue;
      }

      const imp = f.importance ?? 5;
      if (typeof imp !== 'number' || imp < 1 || imp > 10) {
        results.push({
          success: false,
          fact_id: '',
          was_duplicate: false,
          action: 'skipped',
        });
        skipped++;
        continue;
      }

      // PRD-04 DEP-4 block-and-tell, per fact. A blocked fact is reported in
      // its result slot with the block notice; the rest of the batch proceeds.
      const batchPii = screenExplicit(
        { text: f.text, reasoning: f.reasoning, others: { type: f.type, scope: f.scope } }, // stored as tags
        allowSensitive,
        confirmToken,
      );
      if (batchPii.notice) {
        results.push({
          success: false,
          fact_id: '',
          was_duplicate: false,
          action: 'skipped',
          ...batchPii.notice,
        } as RememberOutput);
        skipped++;
        continue;
      }

      try {
        const storeResult = await storeSingleFact(client, {
          text: f.text,
          importance: imp,
          type: f.type,
          scope: f.scope,
          reasoning: f.reasoning,
          force: normalizeForce(f.force),
          replaces: normalizeReplaces(f.replaces),
          confirmToken,
        });

        if (storeResult.action === 'already_stored') {
          dedupSkipped++;
          skipped++;
        } else if (storeResult.action === 'possible_duplicate') {
          possibleDuplicates++;
          skipped++;
        } else if (!storeResult.success || storeResult.action === 'confirmation_required') {
          skipped++;
        } else if (storeResult.action === 'replaced') {
          replaced++;
          created++;
        } else {
          created++;
        }

        results.push(storeResult);
      } catch (error) {
        results.push({
          success: false,
          fact_id: '',
          was_duplicate: false,
          action: 'skipped',
        });
        skipped++;
      }
    }

    const batchResult: BatchRememberOutput = {
      success: created > 0,
      results,
      total: factsArray.length,
      created,
      skipped,
      dedup_skipped: dedupSkipped,
      dedup_superseded: 0,
      possible_duplicates: possibleDuplicates,
      replaced,
    };

    if (_onRememberCallback && created > 0) {
      _onRememberCallback();
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify(batchResult),
      }],
    };
  }

  // ── Single-fact mode (backward compat) ─────────────────────────────────────
  const singleInput = input as unknown as RememberInputSingle;

  if (!singleInput.fact || typeof singleInput.fact !== 'string' || singleInput.fact.trim().length === 0) {
    return toolError('Invalid input: fact is required and must be a non-empty string');
  }

  if (singleInput.importance !== undefined) {
    if (typeof singleInput.importance !== 'number' || singleInput.importance < 1 || singleInput.importance > 10) {
      return toolError('Invalid input: importance must be a number between 1 and 10');
    }
  }

  // Support both top-level and metadata-nested scope/reasoning for flexibility.
  const topLevelScope = typeof (input as Record<string, unknown>).scope === 'string'
    ? (input as Record<string, unknown>).scope as string
    : undefined;
  const topLevelReasoning = typeof (input as Record<string, unknown>).reasoning === 'string'
    ? (input as Record<string, unknown>).reasoning as string
    : undefined;
  const metaScope = typeof (singleInput.metadata as Record<string, unknown> | undefined)?.scope === 'string'
    ? ((singleInput.metadata as Record<string, unknown>).scope as string)
    : undefined;
  const metaReasoning = typeof (singleInput.metadata as Record<string, unknown> | undefined)?.reasoning === 'string'
    ? ((singleInput.metadata as Record<string, unknown>).reasoning as string)
    : undefined;

  // PRD-04 DEP-4 block-and-tell. First gate after validation, so a blocked
  // value never reaches a log line below.
  const singlePii = screenExplicit(
    {
      text: singleInput.fact,
      reasoning: topLevelReasoning ?? metaReasoning,
      others: { type: singleInput.metadata?.type, scope: topLevelScope ?? metaScope }, // stored as tags
    },
    allowSensitive,
    confirmToken,
  );
  if (singlePii.notice) {
    return {
      content: [{ type: 'text', text: JSON.stringify(singlePii.notice) }],
    };
  }

  try {
    const storeResult = await storeSingleFact(client, {
      text: singleInput.fact,
      importance: singleInput.importance ?? 5,
      type: singleInput.metadata?.type,
      expiresAt: singleInput.metadata?.expires_at,
      scope: topLevelScope ?? metaScope,
      reasoning: topLevelReasoning ?? metaReasoning,
      force: normalizeForce(singleInput.force),
      replaces: normalizeReplaces(singleInput.replaces),
      confirmToken,
    });

    if (_onRememberCallback && storeResult.success && !isGateStopAction(storeResult.action)) {
      _onRememberCallback();
    }

    return {
      content: [{
        type: 'text',
        text: JSON.stringify(storeResult),
      }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error occurred';
    return toolError(`Failed to store memory: ${message}`);
  }
}
