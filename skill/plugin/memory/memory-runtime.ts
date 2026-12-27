/**
 * memory-runtime — adapter that bridges OpenClaw's FILE-ORIENTED memory
 * result shapes to TR's ENCRYPTED-FACT + ON-CHAIN vault.
 *
 * Phase 2 (Task 2.1) of the OpenClaw native integration plan
 * (docs/plans/2026-06-21-openclaw-native-integration-plan.md, 2026-06-21).
 *
 * WHY THIS FILE EXISTS — the load-bearing discovery:
 *   OpenClaw 2026.6.8's memory subsystem calls
 *   `runtime.getMemorySearchManager(...)` to get a MemorySearchManager,
 *   then `.search(query)` / a file-read method on it. Its result shapes
 *   are FILE-ORIENTED:
 *     search()    -> MemorySearchResult[] where each hit =
 *       { path, startLine, endLine, score, snippet, source, citation? }
 *     read-by-rel -> { text, path, truncated?, from?, lines?, nextFrom? }
 *
 *   TR's vault is ENCRYPTED-FACT + ON-CHAIN: facts have an id, encrypted
 *   blob, blind index, plaintext (after decrypt), scope, pinned flag.
 *   So this adapter SYNTHESIZES file-shaped results from decrypted facts:
 *     path      = FACT_PATH_PREFIX + factId   (a synthetic URI)
 *     startLine = 1, endLine = line-count of plaintext (synthetic)
 *     snippet   = decrypted plaintext (truncated to 500 chars)
 *     source    = 'memory', citation = factId
 *   The read-by-rel path reverses relPath -> id -> decrypt.
 *
 *   This is THE thing that makes TR's on-chain vault look like a memory
 *   corpus to OpenClaw's `active-memory` sub-agent and the
 *   `memory_search` / `memory_get` tools.
 *
 * SCANNER-CLEAN HARD CONTRACT (env=N net=N):
 *   This file is pure orchestration. It touches NO environment state and
 *   performs NO outbound network I/O. All subgraph + decrypt work lives
 *   in the injected `recall` / `getById` closures (wired to the real
 *   pipeline in Task 2.3: subgraph-search + vault-crypto.decrypt +
 *   reranker). Keeping all I/O in those closures is what keeps this file
 *   clean under OpenClaw's per-file scanner rules — neither the
 *   env-harvesting pair nor the disk-exfil pair can ever co-occur here.
 *   `npm run check-scanner` must remain 0 flags; this docstring itself
 *   avoids the literal trigger tokens for that reason.
 *
 * PHASE 2 STATUS:
 *   - Task 2.1: `createTrMemorySearchManager` (shipped).
 *   - Task 2.3: `createTrMemoryPluginRuntime` (shipped) — the
 *     MemoryPluginRuntime wrapper that owns the wiring surface OpenClaw's
 *     memory subsystem calls. The actual binding of recall/getById to the
 *     real subgraph-search + vault-crypto.decrypt + reranker pipeline
 *     happens in Task 2.7's `buildRecallDeps` inside register().
 *   - Task 2.4: `buildPromptSection` (shipped) — recall guidance +
 *     quota warning + pinned facts. Mirrors memory-core's branching on
 *     memory_search/memory_get availability, adapted to TR's encrypted
 *     vault, plus the Hermes-grade extras (quota + pinned). The real
 *     quota/pinned binding happens in Task 2.7's `buildRecallDeps`.
 *   - Task 2.5: `buildFlushPlan` — the `flushPlanResolver`. It returns null
 *     (#1025): no flush turn runs. The extraction every 3 turns saves.
 */

// ---------------------------------------------------------------------------
// Imports — kept scoped. memory-runtime.ts stays self-contained (no OpenClaw
// type import) so the plugin compiles without depending on OpenClaw's type
// package.
// ---------------------------------------------------------------------------
// Type-only import of the v1 taxonomy types so the save-input contract is typed
// against the single source of truth in extractor.ts. Erased at build time
// (mirrors memory/pin.ts:26), so it adds no runtime coupling and does not
// affect this file's scanner-clean posture.
import type { MemoryType, MemoryScope, ExtractedEntity } from '../extraction/extractor.js';
import { RECALL_MARKS } from './recall-block.js';

// ---------------------------------------------------------------------------
// Types — injected caller shapes. Kept loose (no OpenClaw type import) so
// the plugin compiles without depending on OpenClaw's type package. The
// returned manager is STRUCTURALLY compatible with OpenClaw's
// MemorySearchManager interface at runtime.
// ---------------------------------------------------------------------------

/**
 * A decrypted fact ready to be surfaced as a memory hit. `pinned` is
 * optional and forwarded by recall if the pipeline already knows it.
 */
export interface TrFact {
  id: string;
  plaintext: string;
  score: number;
  pinned?: boolean;
}

/**
 * recall() runs the real subgraph-search + decrypt + reranker pipeline.
 * `signal` lets the caller cancel an in-flight recall (forwarded from
 * active-memory's search); `sessionKey` scopes the recall to a session.
 */
/** `incomplete`: a part of the vault could not be read. */
export type TrRecallResult = TrFact[] & { incomplete?: boolean };

export interface TrRecallFn {
  (
    query: string,
    opts?: { maxResults?: number; signal?: AbortSignal; sessionKey?: string },
  ): Promise<TrRecallResult>;
}

/** getById() decrypts a single fact by id (the read-back reverse path). */
export interface TrGetFn {
  (id: string): Promise<{ id: string; plaintext: string } | null>;
}

// ---------------------------------------------------------------------------
// Types — memory_save (internal#499). The write sibling of recall/getById.
//
// WHY THIS EXISTS:
//   recall/getById are the READ pipeline (they back memory_search/memory_get).
//   The plugin registered no WRITE tool, so an explicit "remember X" had no
//   agent-driven store path — the agent shelled out to `tr remember` (GNU
//   coreutils `tr`), got no output, and reported "Saved" (silent data loss).
//   `store` is the WRITE closure: it routes the fact through the SAME
//   storeExtractedFacts pipeline extraction/import use (wired in index.ts's
//   buildRecallDeps), returning a truthful ok/stored the agent reports verbatim.
//
//   The closure — NOT the tool — applies domain defaults (type → 'claim',
//   importance → 8, source → 'user') and builds the canonical ExtractedFact.
//   The input here carries only what the agent explicitly supplied, so the
//   tool stays scanner-trivial orchestration and the domain logic stays in
//   index.ts alongside the rest of the network surface.
// ---------------------------------------------------------------------------

/**
 * The fact an agent explicitly asked to persist via `memory_save`. `text` is
 * required; every other field is optional and defaulted by the store closure
 * in index.ts when absent.
 */
export interface TrMemorySaveInput {
  text: string;
  /** v1 taxonomy type. Defaults to 'claim' in the store closure. */
  type?: MemoryType;
  /** 1-10 salience. Defaults to 8 (explicit-remember weight) in the closure. */
  importance?: number;
  /** Structured entities for trapdoor generation. */
  entities?: ExtractedEntity[];
  /** v1 life-domain scope. */
  scope?: MemoryScope;
  /** Decision-with-reasoning "because Y" clause (type='commitment'/'claim'). */
  reasoning?: string;
  /** `force=true`: keep both facts when a similar one exists; only an exact duplicate is stopped. */
  force?: boolean;
  /** Id of a stored fact this one replaces (the old fact is tombstoned after the new one is stored). */
  replaces?: string;
  /** `confirm_token` from a `confirmation_required` result (replacing a pinned fact). */
  confirmToken?: string;
  /** The user's yes to a sensitive-data block (#1095). */
  allowSensitive?: boolean;
  /** Forgotten entries the user was already asked about (set by `guardedStore`). */
  askedIds?: string[];
}

/**
 * Truthful store outcome. `ok:false` means the fact was NOT persisted (agent
 * must relay `error`); `ok:true` + `stored:0` means the store path ran but the
 * fact was a near-duplicate / skipped by dedup (agent says "not stored", NOT
 * "Saved"); `ok:true` + `stored>=1` means persisted.
 */
export interface TrMemorySaveResult {
  ok: boolean;
  /** Count of newly persisted facts (0 on dedup/skip/failure). */
  stored: number;
  /** Present iff ok:false — the reason the store path did not persist. */
  error?: string;
  /**
   * Outcome of the explicit write gate (same names as MCP / Hermes):
   * `stored`, `replaced`, `already_stored`, `possible_duplicate`,
   * `confirmation_required` (pinned `replaces`), `skipped` (a later check
   * dropped the write). Absent on a failure.
   */
  action?: 'stored' | 'replaced' | 'already_stored' | 'possible_duplicate' | 'confirmation_required' | 'skipped';
  /** Stored, but the existing memories could not be read in full. */
  duplicate_check?: 'not_done';
  /** Text for the agent to read; the tool uses it instead of its default message. */
  message?: string;
  /** Extra result fields (`existing_fact_id`, `existing_text`, `confirm_token`, ...). */
  details?: Record<string, unknown>;
}

/**
 * store() persists one explicitly-remembered fact through storeExtractedFacts.
 * Bound to the real encrypt/index/submit pipeline in index.ts's buildRecallDeps
 * (the same path auto-extraction + smart-import use) — NOT reimplemented.
 */
export interface TrMemorySaveFn {
  (input: TrMemorySaveInput): Promise<TrMemorySaveResult>;
}

export interface TrMemorySearchManagerDeps {
  recall: TrRecallFn;
  getById: TrGetFn;
}

// ---------------------------------------------------------------------------
// Types — promptBuilder (Task 2.4)
// ---------------------------------------------------------------------------

/**
 * Quota state injected into `buildPromptSection` so the prompt guidance can
 * warn the agent (and indirectly the user) that new memories may not be
 * saved. Mirrors Hermes `on_session_start`'s quota-warning logic.
 *
 * Two shapes, discriminated by presence of `denied`:
 *   - `{ usedPct }`   — percentage of the monthly write budget consumed.
 *                      Warns when STRICTLY greater than 80 (matches Hermes
 *                      `used / limit > 0.8`).
 *   - `{ denied: true }` — the last capture attempt was rejected by the
 *                      relay (HTTP 403 / quota exhausted). Always warns.
 *
 * Caller (Task 2.7's `buildRecallDeps` in register()) binds this to the
 * paired account's real billing/quota state; the value is read from the
 * TR client, NOT from the host environment, which keeps this file
 * scanner-clean.
 */
export type TrQuotaState = { usedPct: number } | { denied: true };

/**
 * A pinned fact surfaced as always-relevant context by the prompt builder.
 * `id` is the on-chain fact id (also usable as a `memory_get` citation);
 * `plaintext` is the already-decrypted text (the caller in 2.7 decrypts).
 */
export interface TrPinnedFact {
  id: string;
  plaintext: string;
}

/**
 * Injected deps for `buildPromptSection`. Carries the runtime quota state
 * and the decrypted pinned facts so the builder itself performs no
 * environment read and no network I/O — it just renders strings.
 */
export interface TrPromptBuilderDeps {
  quota?: TrQuotaState;
  pinned?: TrPinnedFact[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Synthetic URI prefix encoding a fact id as a memory path. Reversible by
 * readFile() so the active-memory sub-agent can dereference any hit.
 */
export const FACT_PATH_PREFIX = 'totalreclaw://facts/';

/** Maximum snippet length surfaced in search() hits. Keeps tool payloads small. */
const SNIPPET_MAX = 500;

// No default search cap here: when the caller passes no maxResults, the
// recall closure resolves it (env TOTALRECLAW_RECALL_TOP_K > relay
// features.recall_top_k > 16 — see getRecallTopK in index.ts), so the relay
// knob also reaches memory_search.

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toLineCount(s: string): number {
  // '' -> 1 (a single empty line), 'a\nb' -> 2. Used purely for synthetic
  // startLine/endLine; OpenClaw treats these as display hints, not offsets.
  return s.split('\n').length;
}

// ---------------------------------------------------------------------------
// createTrMemorySearchManager — the adapter factory
// ---------------------------------------------------------------------------

export function createTrMemorySearchManager(deps: TrMemorySearchManagerDeps) {
  /**
   * search(): run recall, sort defensively by score, filter by minScore if
   * requested, and synthesize file-shaped MemorySearchResult hits. We sort
   * defensively here rather than relying on recall()'s ordering — the
   * `score` field exists for exactly this, and n <= maxResults so it's
   * effectively free. signal + sessionKey are forwarded so an aborted
   * active-memory search actually cancels the in-flight recall.
   */
  async function search(
    query: string,
    opts?: { maxResults?: number; minScore?: number; signal?: AbortSignal; sessionKey?: string },
  ) {
    const max = opts?.maxResults;
    const minScore = opts?.minScore;
    const facts = await deps.recall(query, {
      ...(max !== undefined ? { maxResults: max } : {}),
      signal: opts?.signal,
      sessionKey: opts?.sessionKey,
    });
    facts.sort((a, b) => b.score - a.score);
    const filtered = minScore === undefined ? facts : facts.filter((f) => f.score >= minScore!);
    const hits = (max !== undefined ? filtered.slice(0, max) : filtered).map((f) => ({
      path: `${FACT_PATH_PREFIX}${f.id}`,
      startLine: 1,
      endLine: toLineCount(f.plaintext),
      score: f.score,
      snippet: f.plaintext.slice(0, SNIPPET_MAX),
      source: 'memory' as const,
      citation: f.id,
      note: RECALL_MARKS.note,
    }));
    return facts.incomplete ? Object.assign(hits, { incomplete: true }) : hits;
  }

  /**
   * readFile(): reverse relPath -> id -> decrypt. Supports optional
   * `from` / `lines` pagination for large facts (1-indexed line ranges,
   * matching OpenClaw's convention). Returns nextFrom when more lines
   * remain so the caller can page.
   */
  async function readFile(params: { relPath: string; from?: number; lines?: number }) {
    const id = params.relPath.startsWith(FACT_PATH_PREFIX)
      ? params.relPath.slice(FACT_PATH_PREFIX.length)
      : params.relPath;
    const f = await deps.getById(id);
    if (!f) throw new Error(`fact not found: ${id}`);

    const from = params.from && params.from > 0 ? params.from : 1;
    const want = params.lines && params.lines > 0 ? params.lines : undefined;

    const allLines = f.plaintext.split('\n');
    const totalLines = allLines.length;
    const sliceEnd = want === undefined ? totalLines : Math.min(from + want - 1, totalLines);
    const text = allLines.slice(from - 1, sliceEnd).join('\n');
    const truncated = want !== undefined && from + want - 1 < totalLines;
    const nextFrom = truncated ? from + want! : undefined;

    return {
      ...RECALL_MARKS,
      text,
      // The payload id, whichever id form the caller passed.
      path: `${FACT_PATH_PREFIX}${f.id || id}`,
      truncated,
      from,
      // Clamp to non-negative: when `from` exceeds totalLines (e.g. reading
      // past the end of a 1-line fact), sliceEnd - from + 1 goes negative.
      // A bridge must never surface a negative line count.
      lines: Math.max(0, sliceEnd - from + 1),
      nextFrom,
    };
  }

  function status() {
    // `backend: 'builtin'` mirrors OpenClaw's non-qmd providers. The
    // provider string is what the active-memory sub-agent logs against.
    return { backend: 'builtin' as const, provider: 'totalreclaw' };
  }

  /**
   * probeEmbeddingAvailability / probeVectorAvailability: optimistic OK
   * here. The real availability depends on the injected pipeline (Task
   * 2.3 wires the embedder + vector store); this adapter doesn't own
   * that state, so the probes report ok until 2.3 gives them real hooks.
   */
  async function probeEmbeddingAvailability() {
    // TODO(task 2.3): replace with real embedder probe.
    return { ok: true };
  }

  async function probeVectorAvailability() {
    // TODO(task 2.3): replace with real vector-store probe.
    return true;
  }

  async function close() {}

  return {
    search,
    readFile,
    status,
    probeEmbeddingAvailability,
    probeVectorAvailability,
    close,
  };
}

// ---------------------------------------------------------------------------
// createTrMemoryPluginRuntime — the MemoryPluginRuntime wrapper (Task 2.3)
// ---------------------------------------------------------------------------
//
// WHY THIS WRAPPER EXISTS:
//   OpenClaw 2026.6.8's memory subsystem does NOT call search/get directly.
//   It calls `runtime.getMemorySearchManager(...)` to obtain a
//   MemorySearchManager, then invokes `.search()` / readFile on it. It also
//   calls `resolveMemoryBackendConfig` to decide between the built-in
//   provider and an external `qmd` process, and `close*` on shutdown.
//
//   So this wrapper is the seam OpenClaw actually talks to. It returns a
//   fresh TrMemorySearchManager bound to the injected recall/getById
//   pipeline on each getMemorySearchManager call. TR is its own backend
//   (not qmd), so resolveMemoryBackendConfig reports `builtin`.
//
//   The real pipeline binding — recall/getById wired to subgraph-search +
//   vault-crypto.decrypt + reranker, parameterized by the paired account —
//   is Task 2.7's `buildRecallDeps` in register(). This wrapper just carries
//   whatever deps it's given.
//
// SCANNER-CLEAN HARD CONTRACT (env=N net=N):
//   This function is pure orchestration. It touches NO environment state and
//   performs NO outbound network I/O. The injected deps own all I/O. The
//   `cfg` parameter is held as opaque (`unknown`) on purpose — the plugin
//   does not import OpenClaw's config type, and getMemorySearchManager does
//   not read anything off cfg (the paired-account context arrives via deps
//   bound in 2.7, not via cfg here).
//
// ERROR CONTRACT:
//   getMemorySearchManager MUST NEVER throw out of its async boundary — a
//   failure to construct the adapter surfaces as `{ manager: null, error }`.
//   Today construction is a closure capture and cannot realistically fail,
//   but the try/catch is the durable guarantee for the day 2.7 adds
//   paired-account resolution at construction time.

export function createTrMemoryPluginRuntime(deps: TrMemorySearchManagerDeps) {
  return {
    async getMemorySearchManager(_params: {
      cfg: unknown;
      agentId: string;
      purpose?: string;
    }): Promise<{ manager: ReturnType<typeof createTrMemorySearchManager> | null; error?: string }> {
      try {
        return {
          manager: createTrMemorySearchManager(deps),
          error: undefined as string | undefined,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { manager: null, error: msg };
      }
    },

    resolveMemoryBackendConfig(_params: { cfg: unknown; agentId: string }): {
      backend: 'builtin';
    } {
      // TR is its own backend — never the external qmd process path.
      return { backend: 'builtin' as const };
    },

    async closeMemorySearchManager(_params: { cfg: unknown; agentId: string }): Promise<void> {
      // No per-manager resources to release today: the adapter holds only the
      // injected closures; the closures' lifetimes are owned by register().
      // Task 2.7 may add connection-pool / embedder teardown here.
    },

    async closeAllMemorySearchManagers(): Promise<void> {
      // See closeMemorySearchManager — no-op until 2.7 binds pool resources.
    },
  };
}

// ---------------------------------------------------------------------------
// buildPromptSection — recall guidance + quota warning + pinned facts
// (Task 2.4)
// ---------------------------------------------------------------------------
//
// WHY THIS EXISTS:
//   OpenClaw's memory subsystem calls the registered `promptBuilder` to
//   inject memory guidance into the agent's system prompt. The bundled
//   memory-core's reference branches on which memory tools are available:
//     search + get  -> search first, then pull only the needed lines.
//     search only   -> search and answer from the matching results.
//     get only      -> pull only the needed lines.
//     neither       -> no guidance.
//   TR's promptBuilder mirrors that branching BUT adapts the wording to
//   TR's encrypted-vault model (the agent doesn't see files; it calls
//   memory_search/memory_get which decrypt on the fly), AND adds two
//   Hermes-grade extras via injected deps:
//
//     1. QUOTA WARNING — when the vault is near quota (>80% used) OR the
//        last capture hit a 403, prepend a one-line warning so the agent
//        can tell the user new memories may not be saved. Mirrors Hermes
//        `on_session_start`'s billing-cache >0.8 + 403 path.
//
//     2. PINNED FACTS — always surface pinned facts as a `Pinned memories:`
//        block, regardless of the query. These are always-relevant (user
//        preferences, core commitments) and mirror Hermes surfacing
//        pinned facts at session start.
//
//   The quota + pinned data arrive via the injected `deps` object so this
//   function stays environment/network clean — the caller in Task 2.7's
//   `buildRecallDeps` binds real quota/pinned from the paired account.
//   `citationsMode` is accepted for shape compatibility with the
//   MemoryPluginCapability contract; it does not alter the guidance today
//   (memory-core itself does not branch on it either, as of 2026.6.8).
//
// SCANNER-CLEAN HARD CONTRACT (env=N net=N):
//   This function is pure string rendering. It touches NO host environment
//   state and performs NO outbound network I/O. All quota + pinned data
//   arrives via the deps parameter; the host environment and network
//   primitives are never referenced. Neither the env-harvesting pair nor
//   the disk-exfil pair can ever co-occur here — this docstring itself
//   avoids the literal trigger tokens for that reason.

/** Quota threshold above which the warning fires. Matches Hermes >0.8. */
const QUOTA_WARN_THRESHOLD_PCT = 80;

/**
 * Build the memory-prompt guidance section. Returns an array of lines
 * (OpenClaw concatenates them into the system prompt).
 *
 * Ordering when all three are present:
 *   1. (optional) quota warning  — prepended so it's the first thing the
 *      agent sees; a near-full vault affects every capture decision.
 *   2. recall guidance           — the memory-core branching block.
 *   3. (optional) pinned block   — appended so always-relevant facts sit
 *      after the recall instructions the agent must follow.
 */
export function buildPromptSection(
  params: { availableTools: Set<string>; citationsMode?: unknown },
  deps: TrPromptBuilderDeps = {},
): string[] {
  const out: string[] = [];

  // (1) Quota warning — prepend when >80% used OR on 403/denied.
  if (deps.quota !== undefined) {
    const q = deps.quota;
    const isOver =
      'denied' in q ? q.denied === true : typeof q.usedPct === 'number' && q.usedPct > QUOTA_WARN_THRESHOLD_PCT;
    if (isOver) {
      // Wording mirrors Hermes: tells the agent new memories may not be
      // saved so it can surface the state to the user when relevant.
      out.push(
        '⚠️ TotalReclaw memory near quota — some new memories may not be saved. ' +
          'Let the user know if they ask why something was not remembered.',
      );
    }
  }

  // (2) Recall guidance — branch on memory tool availability, same shape
  // as memory-core but adapted to TR's encrypted-vault model. The agent
  // never sees files; memory_search / memory_get decrypt on demand.
  const hasSearch = params.availableTools.has('memory_search');
  const hasGet = params.availableTools.has('memory_get');

  if (hasSearch && hasGet) {
    out.push(
      'Before answering anything about prior work, decisions, dates, people, ' +
        'preferences, or todos: run memory_search against the user’s encrypted ' +
        'TotalReclaw memory vault, then use memory_get to pull only the needed ' +
        'facts in full. If your confidence is low after searching, say you ' +
        'checked memory and could not find it.',
    );
  } else if (hasSearch) {
    out.push(
      'Before answering anything about prior work, decisions, dates, people, ' +
        'preferences, or todos: run memory_search against the user’s encrypted ' +
        'TotalReclaw memory vault and answer from the matching results. If your ' +
        'confidence is low after searching, say you checked memory and could ' +
        'not find it.',
    );
  } else if (hasGet) {
    out.push(
      'When you need a specific prior fact, use memory_get to pull it in full ' +
        'from the user’s encrypted TotalReclaw memory vault. Do not speculate ' +
        'about prior work, decisions, dates, people, preferences, or todos ' +
        'without checking memory first.',
    );
  }
  // If neither tool is available, no recall guidance is emitted (matches
  // memory-core's no-guidance path). Pinned facts below still surface.

  // Said each turn: the header in MEMORY.md is not there during the host's
  // first set-up of a workspace.
  if (params.availableTools.has('memory_save')) {
    out.push('To remember a fact about the user, call memory_save. Do not write it to MEMORY.md.');
  }

  // Without this the agent has no export to offer, and may present a search
  // result, which is a part of the vault, as one.
  if (hasSearch) {
    out.push(
      'If the user asks to export, back up, download or move their memories: you cannot make the export, and search results are not one. ' +
        'Tell them to run `openclaw totalreclaw export` in a terminal on the computer that runs OpenClaw; it saves a file ' +
        'that only their user can read. Without a terminal: app.totalreclaw.xyz, unlock with the recovery phrase, ' +
        'Settings, Export. Never ask for the phrase in the chat. ' +
        'A question about what you know or remember about them is a search, not an export.',
    );
  }

  // (3) Pinned facts — always surface, even with no memory tools, because
  // pinned facts are always-relevant context the agent should know
  // regardless of whether it can also search/get.
  const pinned = deps.pinned;
  if (pinned !== undefined && pinned.length > 0) {
    out.push('Pinned memories (always relevant):');
    for (const p of pinned) {
      // Each pinned fact on its own line, prefixed so the agent can tell
      // the block apart from the recall guidance above. The plaintext is
      // already decrypted by the caller (Task 2.7 binds this to the real
      // pinned-fact lookup + decrypt pipeline).
      out.push(`- ${p.plaintext}`);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// buildFlushPlan — flushPlanResolver
// ---------------------------------------------------------------------------
//
// Always null (#1025). With a plan, OpenClaw runs a model turn that writes
// what it extracts, as readable text, to a file in the agent workspace.
// Nothing read that file.
//
// The resolver stays registered. Without one, OpenClaw takes the resolver of
// its built-in memory plugin, which writes readable notes to `memory/`.
//
// Saving does not depend on it: the extraction every 3 turns does that. Most
// compactions, automatic ones too, give `before_compaction` no messages, so it
// saves nothing then (#1056).

/** Signature of memory-core's `MemoryFlushPlanResolver`; TR's plan is always null. */
export type MemoryFlushPlanResolver = (params: { cfg?: unknown; nowMs?: number }) => null;

export function buildFlushPlan(_params: { cfg?: unknown; nowMs?: number } = {}): null {
  return null;
}
