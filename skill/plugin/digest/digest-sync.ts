/**
 * TotalReclaw Plugin — digest read path (Stage 3b).
 *
 * Loads the latest digest claim from the subgraph, checks staleness, and
 * returns the pre-compiled `promptText` for injection into before_prompt_build.
 * Triggers background recompilation (non-blocking) when the digest is stale
 * and the guard conditions (>=10 new claims OR >=24h) are met.
 *
 * The digest is stored on-chain as a regular encrypted fact where the
 * decrypted content is a canonical Claim with category="dig" and a
 * distinctive keyed marker tag (`digestTag`).
 */

import { digestTag } from '../crypto/vault-crypto.js';
import { createRequire } from 'node:module';
import { piiDecision } from '../forget/pii-check.js';
import {
  DIGEST_CLAIM_CAP,
  buildDigestClaim,
  extractDigestFromClaim,
  hoursSince,
  isDigestStale,
  shouldRecompile,
  type DigestMode,
} from '../extraction/claims-helper.js';

const requireWasm = createRequire(import.meta.url);
let _wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm() {
  if (!_wasm) _wasm = requireWasm('@totalreclaw/core');
  return _wasm!;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DigestLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ParsedDigest = any;

export interface LoadedDigest {
  digest: ParsedDigest;
  claimId: string;
  createdAt: number;
}

export interface EvaluateDigestStateInput {
  digestVersion: number;
  currentMaxCreatedAt: number;
  countNewClaims: number;
  hoursSinceCompilation: number;
}

export interface DigestState {
  stale: boolean;
  recompile: boolean;
}

export interface CompileDigestCoreInput {
  claimsJson: string;
  nowUnixSeconds: number;
  mode: DigestMode;
  /**
   * Optional LLM invocation. Receives the compiled prompt and must return
   * the raw model output. Throw on HTTP error or timeout — compileDigestCore
   * catches and falls back to the template path.
   */
  llmFn: ((prompt: string) => Promise<string>) | null;
  logger: DigestLogger;
}

// ---------------------------------------------------------------------------
// Stub / tombstone blob detection
// ---------------------------------------------------------------------------

/**
 * Is this subgraph-stored blob a supersede tombstone or other non-content
 * stub? The 3.0.7-rc.1 QA found that 7 of 25 facts on the QA wallet had
 * `encryptedBlob == "0x00"` — a 1-byte stub written as a supersede
 * tombstone. The digest pipeline attempted to decrypt these unconditionally
 * and produced 5 `Digest: decrypt failed … Encrypted data too short`
 * warnings per QA window.
 *
 * We deliberately ONLY short-circuit shapes that cannot plausibly contain
 * a real XChaCha20-Poly1305 payload — a valid ciphertext must be at
 * least 40 bytes (24B nonce + 16B tag). We stay conservative about
 * "short-but-non-stub" blobs: if someone's wire format changes and we
 * see a 30-byte blob, that's a legitimate decrypt-failure case worth
 * logging as a WARN, not silently skipping. So the check is:
 *
 *   - Empty string                        → stub
 *   - Just the `0x` / `0X` prefix         → stub
 *   - All-zero hex (e.g. "0x00", "00")    → stub (explicit tombstone)
 *
 * Anything else falls through to the decrypt attempt.
 *
 * Called from both `loadLatestDigest` (digest read path) and
 * `fetchAllActiveClaims` (digest recompile path).
 */
export function isStubBlob(hex: string): boolean {
  if (typeof hex !== 'string') return true;
  const stripped = (hex.startsWith('0x') || hex.startsWith('0X')) ? hex.slice(2) : hex;
  if (stripped.length === 0) return true;
  // All-zero hex is the explicit tombstone shape the relay emits
  // when marking a fact superseded (seen as "0x00" on the QA wallet,
  // but any "00...00" of any length is semantically the same).
  return /^0+$/i.test(stripped);
}

// ---------------------------------------------------------------------------
// Recompile-in-progress guard (in-memory, per-process)
// ---------------------------------------------------------------------------

let _recompileInProgress = false;

/** Is a digest recompilation currently running for this process? */
export function isRecompileInProgress(): boolean {
  return _recompileInProgress;
}

/** Attempt to acquire the recompile lock. Returns true on success. */
export function tryBeginRecompile(): boolean {
  if (_recompileInProgress) return false;
  _recompileInProgress = true;
  return true;
}

/** Release the recompile lock — always call in a finally block. */
export function endRecompile(): void {
  _recompileInProgress = false;
}

/**
 * Signature of the claim set that drove the last *scheduled* recompile —
 * the recency probe's `maxCreatedAt` at the moment we called `recompileFn`.
 * `null` means "no attempt yet", which is distinct from any real timestamp
 * (including 0 for an empty vault), so the very first attempt is never
 * mistaken for a repeat.
 *
 * Issue #455: a recompile's on-chain write (digest store + previous-digest
 * tombstone) isn't visible to `loadLatestDigest` until the subgraph indexes
 * it (can take ~20s). Every `before_prompt_build` call in that window still
 * sees the OLD digest against the SAME unchanged set of active claims, so
 * `evaluateDigestState` keeps reporting stale+recompile and would fire a
 * second (third, fourth…) UserOp for content that produces an identical
 * digest. Tracking the signature we already acted on lets us skip those
 * repeats while still recompiling the instant a genuinely newer claim
 * (or a tombstone/supersession, which also bumps the recency probe's
 * `maxCreatedAt`) shows up.
 */
let _lastRecompileSignature: number | null = null;
/** The filter refused the newest compile: the stored digest ends at its normal age (#1095). */
let _compileRefused = false;
/** The stored digest that was refused on read and is being compiled again. */
let _recompiledForRefused: string | null = null;

/** Test-only helper to reset module state between cases. */
export function __resetDigestSyncState(): void {
  _recompileInProgress = false;
  _lastRecompileSignature = null;
  _compileRefused = false;
  _recompiledForRefused = null;
}

// ---------------------------------------------------------------------------
// Pure staleness + guard evaluation
// ---------------------------------------------------------------------------

/**
 * Combine staleness + guard checks into one decision.
 *
 * The caller still needs to consult `isRecompileInProgress()` before firing
 * the background task — this function is purely about the digest's age.
 */
export function evaluateDigestState(input: EvaluateDigestStateInput): DigestState {
  const stale = isDigestStale(input.digestVersion, input.currentMaxCreatedAt);
  if (!stale) return { stale: false, recompile: false };
  const recompile = shouldRecompile({
    countNewClaims: input.countNewClaims,
    hoursSinceCompilation: input.hoursSinceCompilation,
  });
  return { stale: true, recompile };
}

// ---------------------------------------------------------------------------
// Core compilation (pure, no I/O)
// ---------------------------------------------------------------------------

/**
 * Compile a Digest JSON from an array of Claim JSON.
 *
 * - `mode === 'template'` or `llmFn === null` → template path.
 * - `mode === 'on'` with a non-null `llmFn` → LLM path with template fallback.
 *   Any parsing/assembly/LLM failure logs a warning and falls back silently.
 * - Claim count above DIGEST_CLAIM_CAP forces the template path regardless
 *   of mode, to keep LLM token cost bounded.
 *
 * Returns the Digest JSON as produced by the WASM core.
 */
export async function compileDigestCore(input: CompileDigestCoreInput): Promise<string> {
  const { claimsJson, nowUnixSeconds, mode, llmFn, logger } = input;
  const core = getWasm();
  const nowBig = BigInt(Math.floor(nowUnixSeconds));

  // Check whether we should even attempt the LLM path.
  let useLlm = mode === 'on' && llmFn !== null;
  if (useLlm) {
    try {
      const parsedClaims = JSON.parse(claimsJson);
      if (!Array.isArray(parsedClaims) || parsedClaims.length === 0) {
        useLlm = false;
      } else if (parsedClaims.length > DIGEST_CLAIM_CAP) {
        logger.info(
          `Digest: ${parsedClaims.length} active claims > cap ${DIGEST_CLAIM_CAP}; using template path`,
        );
        useLlm = false;
      }
    } catch {
      useLlm = false;
    }
  }

  if (useLlm && llmFn) {
    try {
      const prompt = core.buildDigestPrompt(claimsJson);
      const raw = await llmFn(prompt);
      if (!raw || typeof raw !== 'string' || raw.trim().length === 0) {
        throw Object.assign(new Error('LLM returned empty response'), { name: 'EmptyLlmResponse' });
      }
      const parsedResponse = core.parseDigestResponse(raw);
      return core.assembleDigestFromLlm(parsedResponse, claimsJson, nowBig);
    } catch (err) {
      const name = err instanceof Error ? err.name : typeof err;
      logger.warn(`Digest LLM compilation failed, falling back to template: ${name}`);
      // fall through to template path
    }
  }

  return core.buildTemplateDigest(claimsJson, nowBig);
}

// ---------------------------------------------------------------------------
// I/O helpers — subgraph reads
// ---------------------------------------------------------------------------

/**
 * Find the latest digest claim on the subgraph for this owner, decrypt it,
 * and return the parsed Digest. Returns null when no digest exists, the
 * subgraph query fails, or the blob is not decryptable.
 *
 * The callback injection keeps this module easy to test — index.ts passes
 * in the real `searchSubgraph` + `decryptFromHex`, tests can pass fakes.
 */
export interface LoadLatestDigestDeps {
  searchSubgraph: (
    owner: string,
    trapdoors: string[],
    maxCandidates: number,
    authKeyHex: string,
  ) => Promise<Array<{ id: string; encryptedBlob: string; createdAt?: string; timestamp?: string }>>;
  decryptFromHex: (hex: string, key: Buffer) => string;
}

export async function loadLatestDigest(
  owner: string,
  authKeyHex: string,
  encryptionKey: Buffer,
  deps: LoadLatestDigestDeps,
  logger: DigestLogger,
): Promise<LoadedDigest | null> {
  let results: Awaited<ReturnType<typeof deps.searchSubgraph>>;
  try {
    results = await deps.searchSubgraph(owner, [digestTag(encryptionKey)], 10, authKeyHex);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`Digest: subgraph query failed: ${msg}`);
    return null;
  }
  if (!results || results.length === 0) return null;

  // Pick the newest block `timestamp` (createdAt as a fallback) among rows
  // with a real (non-stub) blob. Stub blobs are supersede tombstones —
  // see `isStubBlob` above; attempting to decrypt one produces a noisy
  // `Digest: decrypt failed … Encrypted data too short` WARN. We filter
  // them out pre-ranking so we prefer a slightly-older real digest over
  // a newer tombstone. If EVERY candidate is a stub, return null quietly.
  let best: { id: string; encryptedBlob: string; createdAt: number } | null = null;
  let stubCount = 0;
  for (const r of results) {
    if (isStubBlob(r.encryptedBlob)) {
      stubCount++;
      continue;
    }
    const createdAt = parseInt(r.timestamp ?? r.createdAt ?? '0', 10) || 0;
    if (!best || createdAt > best.createdAt) {
      best = { id: r.id, encryptedBlob: r.encryptedBlob, createdAt };
    }
  }
  if (!best) {
    if (stubCount > 0) {
      logger.info(`Digest: all ${stubCount} candidates were tombstone stubs — no digest available`);
    }
    return null;
  }

  try {
    const decrypted = deps.decryptFromHex(best.encryptedBlob, encryptionKey);
    const canonical = getWasm().parseClaimOrLegacy(decrypted);
    const digest = extractDigestFromClaim(canonical);
    if (!digest) {
      logger.warn(`Digest: blob ${best.id.slice(0, 10)}… did not parse as a digest claim`);
      return null;
    }
    return { digest, claimId: best.id, createdAt: best.createdAt };
  } catch (err) {
    const name = err instanceof Error ? err.name : typeof err;
    logger.warn(`Digest: decrypt failed for ${best.id.slice(0, 10)}…: ${name}`);
    return null;
  }
}

/**
 * Probe the subgraph for recency + new-claim signals in one query.
 *
 * Fetches the 10 most-recent active facts (sorted by timestamp DESC from the
 * broadened query), reads each row's block `timestamp` (Unix seconds; a
 * rewritten fact keeps its old `createdAt`, #954), and returns:
 *
 *   - `maxCreatedAt`: the largest createdAt across the 10 rows (or 0 if none)
 *   - `countNewerThan(digestVersion)`: how many of the 10 have createdAt
 *     strictly greater than the digest's version; clamped at 10 by design
 *     (one query, one answer)
 *
 * That's enough to drive the §15.10 recompile guard: the 10-claim threshold
 * is exactly what the single query measures. Any user with more than 10 new
 * claims still trips the guard (we just saturate at 10 instead of knowing
 * the exact count, which doesn't matter — the guard fires either way).
 */
export interface DigestRecencyProbe {
  maxCreatedAt: number;
  countNewerThan(digestVersion: number): number;
  /** The same probe without one row: the digest's own is not a new memory. */
  excluding(id: string): DigestRecencyProbe;
}

export interface GetDigestRecencyProbeDeps {
  searchSubgraphBroadened: (
    owner: string,
    maxCandidates: number,
    authKeyHex: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) => Promise<Array<any>>;
}

/** How long after `compiled_at` a fact may still be missing from the digest. */
export const DIGEST_INDEXING_MARGIN_SECONDS = 300;

/**
 * How many recent facts we fetch to drive the recompile guard. More than the 10
 * new facts that force a recompile, because the digest's own row is left out.
 */
export const DIGEST_RECENCY_PROBE_LIMIT = 12;

export async function getDigestRecencyProbe(
  owner: string,
  authKeyHex: string,
  deps: GetDigestRecencyProbeDeps,
): Promise<DigestRecencyProbe> {
  let results: Array<{ id?: string; createdAt?: string; timestamp?: string }> = [];
  try {
    results = await deps.searchSubgraphBroadened(owner, DIGEST_RECENCY_PROBE_LIMIT, authKeyHex);
  } catch {
    results = [];
  }
  return recencyProbe(results ?? []);
}

function recencyProbe(rows: Array<{ id?: string; createdAt?: string; timestamp?: string }>): DigestRecencyProbe {
  const times: number[] = [];
  for (const r of rows) {
    const ts = parseInt(r.timestamp ?? r.createdAt ?? '0', 10);
    if (!Number.isNaN(ts) && ts > 0) times.push(ts);
  }
  return {
    maxCreatedAt: times.length > 0 ? Math.max(...times) : 0,
    countNewerThan(digestVersion: number): number {
      let n = 0;
      for (const t of times) if (t > digestVersion) n++;
      return n;
    },
    excluding: (id) => recencyProbe(rows.filter((r) => r.id !== id)),
  };
}

/**
 * Fetch all active claims for this owner (up to limit), decrypt each,
 * parse as canonical Claim, and filter out infrastructure claims
 * (digest and entity categories) so only user-facing memories remain.
 *
 * Returns an array of canonical Claim JSON strings (not parsed objects),
 * suitable for passing directly to `buildDigestPrompt` / `buildTemplateDigest`
 * after JSON.stringify-ing the array. The helper wraps them in a JSON array.
 */
export interface FetchAllActiveClaimsDeps {
  searchSubgraphBroadened: (
    owner: string,
    maxCandidates: number,
    authKeyHex: string,
  ) => Promise<Array<{ id: string; encryptedBlob: string; isActive?: boolean }>>;
  decryptFromHex: (hex: string, key: Buffer) => string;
  /** The positions of the rows that state a forgotten fact: the subgraph may still list them (#934). */
  forgotten?: (plaintexts: string[]) => Set<number>;
}

export async function fetchAllActiveClaims(
  owner: string,
  authKeyHex: string,
  encryptionKey: Buffer,
  limit: number,
  deps: FetchAllActiveClaimsDeps,
  logger: DigestLogger,
): Promise<string> {
  // A failed read throws: an empty digest must not replace the old one.
  const rows = await deps.searchSubgraphBroadened(owner, limit, authKeyHex);
  if (!rows || rows.length === 0) return '[]';

  const plaintexts: string[] = [];
  for (const row of rows) {
    if (row.isActive === false) continue;
    // Stub / tombstone blobs (encryptedBlob == "0x00") will always fail
    // decrypt with `Encrypted data too short`. Skip pre-decrypt so we
    // don't spin up a WASM call path per stub — the QA wallet had 7 of
    // 25 facts as stubs, so this matters for recompile cost too.
    if (isStubBlob(row.encryptedBlob)) continue;
    try {
      plaintexts.push(deps.decryptFromHex(row.encryptedBlob, encryptionKey));
    } catch {
      // Skip un-decryptable rows. Don't fail the whole compilation.
    }
  }
  const forgot = new Set<number>();
  if (deps.forgotten) {
    for (let start = 0; start < plaintexts.length; start += 200) {
      await new Promise((r) => setImmediate(r)); // a long list is slow: let others run
      for (const at of deps.forgotten(plaintexts.slice(start, start + 200))) forgot.add(start + at);
    }
  }
  const claimsOut: unknown[] = [];
  for (const [at, decrypted] of plaintexts.entries()) {
    if (forgot.has(at)) continue;
    try {
      const canonicalJson = getWasm().parseClaimOrLegacy(decrypted);
      const claim = JSON.parse(canonicalJson) as { c?: string };
      // Skip infrastructure claims — digest and entity records aren't user memories.
      if (claim.c === 'dig' || claim.c === 'ent') continue;
      // The digest is a new memory, written with no question: `allow` only (#1095).
      if (piiDecision(String((claim as { t?: unknown }).t ?? '')).decision !== 'allow') continue;
      claimsOut.push(claim);
    } catch {
      // Skip un-parseable rows. Don't fail the whole compilation.
    }
  }
  return JSON.stringify(claimsOut);
}

// ---------------------------------------------------------------------------
// Build + inject logic (the full read path pipeline used by the hook)
// ---------------------------------------------------------------------------

export interface RecompileDigestDeps {
  /** Called with the canonical Claim JSON string of the new digest. */
  storeDigestClaim: (canonicalClaimJson: string, compiledAt: string) => Promise<void>;
  /** Tombstone the previous digest (best-effort; failures are non-fatal). */
  tombstoneDigest: (claimId: string) => Promise<void>;
  fetchAllActiveClaimsFn: () => Promise<string>;
  /** LLM invocation, or null when no LLM is configured. */
  llmFn: ((prompt: string) => Promise<string>) | null;
}

export interface RecompileDigestInput {
  mode: DigestMode;
  previousClaimId: string | null;
  nowUnixSeconds: number;
  deps: RecompileDigestDeps;
  logger: DigestLogger;
}

/**
 * Full recompile pipeline. Safe to fire-and-forget (never throws).
 *
 * Steps:
 *   1. Fetch all active claims (decrypted, filtered to user-facing categories)
 *   2. Compile via template or LLM (with template fallback)
 *   3. Wrap as a canonical Claim and encrypt + store on-chain
 *   4. Tombstone the previous digest (if any) so only one digest stays indexed
 *
 * The caller should call `tryBeginRecompile` before scheduling and
 * `endRecompile` in a finally. This function does not touch the guard itself.
 */
export async function recompileDigest(input: RecompileDigestInput): Promise<void> {
  const { mode, previousClaimId, nowUnixSeconds, deps, logger } = input;
  try {
    const claimsJson = await deps.fetchAllActiveClaimsFn();
    // A model wrote or joined it: it is stored only if the filter allows it (#1095).
    const allowed = async (llmFn: typeof deps.llmFn) => {
      const json = await compileDigestCore({ claimsJson, nowUnixSeconds, mode, llmFn, logger });
      const { prompt_text: compiled } = JSON.parse(json) as { prompt_text?: unknown };
      return piiDecision(String(compiled ?? '')).decision === 'allow' ? json : null;
    };
    // The template of the same facts takes the place of a refused model text.
    const digestJson = (await allowed(deps.llmFn)) ?? (deps.llmFn ? await allowed(null) : null);
    if (digestJson === null) {
      _compileRefused = true;
      logger.warn('Digest: not stored, the sensitive-data check does not allow the compiled text');
      return;
    }
    const compiledAt = new Date(nowUnixSeconds * 1000).toISOString();
    const canonical = buildDigestClaim({ digestJson, compiledAt });
    await deps.storeDigestClaim(canonical, compiledAt);
    _compileRefused = false;
    if (previousClaimId) {
      try {
        await deps.tombstoneDigest(previousClaimId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(`Digest: tombstone of previous ${previousClaimId.slice(0, 10)}… failed: ${msg}`);
      }
    }
    logger.info(`Digest: recompiled and stored (compiledAt=${compiledAt})`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`Digest: recompile failed: ${msg}`);
    _recompiledForForget = 0; // after a forget: tried again at the next session start
  }
}

// ---------------------------------------------------------------------------
// Top-level entry: maybeInjectDigest
// ---------------------------------------------------------------------------

export interface MaybeInjectDigestInput {
  owner: string;
  authKeyHex: string;
  encryptionKey: Buffer;
  mode: DigestMode;
  nowMs: number;
  loadDeps: LoadLatestDigestDeps;
  probeDeps: GetDigestRecencyProbeDeps;
  /** Fired (fire-and-forget) if the guard + state say so. */
  recompileFn: (previousClaimId: string | null) => void;
  /** When the forgotten list last changed (ms). An older digest is not used (#934). */
  forgottenAt?: number;
  logger: DigestLogger;
}

export interface MaybeInjectDigestResult {
  /** When non-null, the caller injects this string into `## Your Memory`. */
  promptText: string | null;
  /** For debugging / session debrief. */
  state: 'off' | 'fresh' | 'stale' | 'first-compile' | 'no-llm-yet' | 'forgot';
}

let _recompiledForForget = 0;

/**
 * Top-level read path helper. Decides whether to return a promptText from
 * the latest digest, kicks off a background recompile when appropriate,
 * and never throws.
 *
 * If this returns `{ promptText: null }`, the caller must fall back to the
 * legacy individual-fact search path — digest injection is a fast path, not
 * a replacement.
 */
export async function maybeInjectDigest(
  input: MaybeInjectDigestInput,
): Promise<MaybeInjectDigestResult> {
  const {
    owner,
    authKeyHex,
    encryptionKey,
    mode,
    nowMs,
    loadDeps,
    probeDeps,
    recompileFn,
    logger,
  } = input;

  if (mode === 'off') {
    return { promptText: null, state: 'off' };
  }

  // Fetch the latest digest and the recency probe in parallel.
  const [loaded, probe] = await Promise.all([
    loadLatestDigest(owner, authKeyHex, encryptionKey, loadDeps, logger),
    getDigestRecencyProbe(owner, authKeyHex, probeDeps),
  ]);

  if (!loaded) {
    // No digest exists yet — schedule a first compile, fall back to legacy search.
    if (!isRecompileInProgress()) {
      recompileFn(null);
    }
    return { promptText: null, state: 'first-compile' };
  }

  // A memory is new when its block time is later than the digest's compile.
  // The digest reads the facts and is mined afterwards, so go by `compiled_at`,
  // minus time for indexing. `compiled_at` is the host's clock: if that is
  // ahead, the block of the digest row is the earlier and counts.
  // `digest.version` is no use: a pin or retype keeps the old date (#954).
  const compiledAt = typeof loaded.digest.compiled_at === 'string' ? loaded.digest.compiled_at : '';
  const compiledMs = Date.parse(compiledAt);
  const since = Number.isFinite(compiledMs)
    ? Math.min(Math.floor(compiledMs / 1000), loaded.createdAt || Infinity) - DIGEST_INDEXING_MARGIN_SECONDS
    : loaded.createdAt;
  const others = probe.excluding(loaded.claimId);

  // Compiled before a forget: it may still state the fact. Once per change.
  const forgottenAt = input.forgottenAt ?? 0;
  if (forgottenAt > 0 && !(Date.parse(compiledAt) > forgottenAt)) {
    if (_recompiledForForget !== forgottenAt && !isRecompileInProgress()) {
      _recompiledForForget = forgottenAt;
      recompileFn(loaded.claimId);
    }
    return { promptText: null, state: 'forgot' };
  }

  // Stored by an older release and refused now: compiled again, once.
  const stored = loaded.digest.prompt_text;
  const refused = typeof stored === 'string' && piiDecision(stored).decision !== 'allow';
  if (refused && _recompiledForRefused !== loaded.claimId && !isRecompileInProgress()) {
    _recompiledForRefused = loaded.claimId;
    recompileFn(loaded.claimId);
  }

  const state = evaluateDigestState({
    digestVersion: since,
    currentMaxCreatedAt: others.maxCreatedAt,
    countNewClaims: others.countNewerThan(since),
    hoursSinceCompilation: hoursSince(compiledAt, nowMs),
  });

  if (state.stale && state.recompile && !isRecompileInProgress()) {
    // Coalesce: only fire if the claim set feeding the digest has actually
    // moved since the last recompile we scheduled. Otherwise we're re-firing
    // for the same content while the previous write is still propagating
    // through subgraph indexing — see `_lastRecompileSignature` above.
    if (others.maxCreatedAt !== _lastRecompileSignature) {
      _lastRecompileSignature = others.maxCreatedAt;
      recompileFn(loaded.claimId);
    } else {
      logger.info('Digest: skip recompile — claim set unchanged');
    }
  }

  // A digest of an empty vault has nothing to say. One that an older release
  // stored is checked here (#1095). After a refused compile no newer one comes,
  // so this one is not shown past the age at which it is compiled again.
  const tooOld = _compileRefused && shouldRecompile({ countNewClaims: 0, hoursSinceCompilation: hoursSince(compiledAt, nowMs) });
  const promptText =
    loaded.digest.fact_count !== 0 && !tooOld && !refused && typeof stored === 'string'
      ? stored
      : null;
  return {
    promptText,
    state: state.stale ? 'stale' : 'fresh',
  };
}
