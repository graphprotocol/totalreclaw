// ---------------------------------------------------------------------------
// Import subsystem — extracted from index.ts.
// ---------------------------------------------------------------------------
//
// The CLI import surface (`openclaw totalreclaw import from|status|abort`):
// adapter parsing, the two-pass smart-import pipeline (profile + triage via
// @totalreclaw/core WASM), batch/chunk execution, and import-state
// bookkeeping. Self-contained except for `storeExtractedFacts` (which closes
// over the plugin session keys and stays in index.ts) — injected via
// configureImportRuntime(). Owns the running-imports count that the
// agent_end hook reads through isImportInProgress()/setImportInProgress().
//
// No environment-variable reads live here (env stays in config.ts / entry.ts per the
// OpenClaw env-harvesting scanner rule).

import { isDroppedWrite, nothingCanBeSaved, whyNothingIsSaved } from '../billing/too-old.js';
import { failureLabel } from '../extraction/store-plan.js';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import {
  writeImportState,
  readImportState,
  isImportStale,
  readMostRecentActiveImport,
  claimImport,
  ownImportRuns,
  isPlainImportId,
  listAllImportStates,
  absoluteImportPath,
  type ImportClaim,
  type ImportState,
} from './import-state-manager.js';
import {
  extractFacts,
  messageToText,
  EXTRACTION_SYSTEM_PROMPT,
  type ExtractedFact,
} from '../extraction/extractor.js';
import { BATCH_CHARS, REPLY_CHARS, readBatch } from '../extraction/session-gate.js';
import { resolveLLMConfig, chatCompletion } from '../llm/llm-client.js';
import { encrypt } from '../crypto/crypto.js';
import type { OpenClawPluginApi, SmartImportContext } from '../runtime/types.js';
import { importTierGate, importGateBlockedMessage } from './import-gate.js';
import { consentText, type ConsentAnswer } from './import-consent.js';
import { modelTarget } from '../llm/model-target.js';

const __cjsRequire = createRequire(import.meta.url);

// storeExtractedFacts is injected from index.ts: it closes over the plugin
// session state (encryption keys, apiClient, subgraph owner), so it stays in
// the composing entry point and is wired in here at register time.
type StoreExtractedFacts = (
  facts: ExtractedFact[],
  logger: OpenClawPluginApi['logger'],
  sourceOverride?: string,
  opts?: { skipStoreGate?: boolean; judge?: boolean; onLeftOut?: (count: number) => void },
) => Promise<number>;
let _storeExtractedFacts: StoreExtractedFacts | null = null;

// The account's plan for the import gate (#911), injected from index.ts (it
// needs the relay URL + auth key). `tier` is null when the billing check failed.
// `routingProblem` set means the contract or chain to write to is unknown (#642).
export type GetImportPlan = () => Promise<{ managed: boolean; tier: string | null; routingProblem?: string }>;
let _getImportPlan: GetImportPlan | null = null;

export function configureImportRuntime(deps: {
  storeExtractedFacts: StoreExtractedFacts;
  getImportPlan?: GetImportPlan;
}): void {
  _storeExtractedFacts = deps.storeExtractedFacts;
  _getImportPlan = deps.getImportPlan ?? null;
}
function storeExtractedFacts(
  facts: ExtractedFact[],
  logger: OpenClawPluginApi['logger'],
  sourceOverride?: string,
  onLeftOut?: (count: number) => void,
): Promise<number> {
  if (!_storeExtractedFacts) throw new Error('import-runtime: configureImportRuntime() not called');
  // Imports stay on the rules: no same-fact judge calls (plan section 7: one
  // LLM call per close pair would multiply across a whole import).
  return _storeExtractedFacts(facts, logger, sourceOverride, { judge: false, onLeftOut });
}

// BUG-2 fix: Skip agent_end extraction during import operations. Import
// failures previously triggered agent_end -> re-extraction -> re-import loops.
// The agent_end hook in index.ts reads this via the getter/setter below.
// A count, not a flag: two imports can run at once, and the pause lasts until
// the last one ends.
let _runningImports = 0;
export function isImportInProgress(): boolean {
  return _runningImports > 0;
}
export function setImportInProgress(value: boolean): void {
  _runningImports = value ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Import handler (for the registerCli `openclaw totalreclaw import-from` surface)
// ---------------------------------------------------------------------------

/**
 * A chunk's messages for `readBatch`. A user's message that is longer than one
 * model call reads is split: an import has no later turn that repeats it.
 */
function toParts(
  messages: Array<{ role: string; text: string; timestamp?: string }>,
  /** The chunk's time in the export, for a message without its own (never today's by guess). */
  chunkTime?: string,
): Array<{ role: string; content: string; timestamp?: string }> {
  return messages.flatMap(({ role, text, timestamp = chunkTime }) => {
    if (role !== 'user') return [{ role, content: text, timestamp }];
    const parts: Array<{ role: string; content: string; timestamp?: string }> = [];
    for (let at = 0; at < text.length; ) {
      // Never cut inside an emoji.
      const content = text.slice(at, at + BATCH_CHARS).replace(/[\uD800-\uDBFF]$/, '');
      parts.push({ role, content, timestamp });
      at += content.length;
    }
    return parts;
  });
}

const SHORTENED = 'Long replies of the assistant are shortened.';
const hasLongReply = (chunks: import('../import-adapters/types.js').ConversationChunk[]): boolean =>
  chunks.some((c) => c.messages.some((m) => m.role === 'assistant' && m.text.length > REPLY_CHARS));

const hashOf = (chunks: import('../import-adapters/types.js').ConversationChunk[]): string =>
  crypto.createHash('sha256')
    .update(JSON.stringify(chunks.map((c) => c.messages.map((m) => [m.role, m.text]))))
    .digest('hex')
    .slice(0, 16);

/** A resume takes only what the run before read. */
const OTHER_FILE = 'This is not the file that this import read, or it is now read differently. ' +
  'Use the same file, or import this one as a new import, without --resume.';

/** Said in the state and the status of an import that could not read everything. */
function unreadMessage(state: Pick<ImportState, 'import_id' | 'source' | 'file_path' | 'total_chunks'>, unread: number[]): string {
  const named = unread.slice(0, 20).map((i) => i + 1).join(', ') + (unread.length > 20 ? ', ...' : '');
  return `Could not read ${unread.length} of ${state.total_chunks} parts (${named}). Read them with ` +
    `${resumeCommand(state)} on the gateway host, or give them up with \`openclaw totalreclaw import abort ${state.import_id}\`.`;
}

function resumeCommand(state: Pick<ImportState, 'import_id' | 'source' | 'file_path'>): string {
  // Single quotes: the shell runs nothing inside them. Windows file names hold no `"`.
  const quoted = (p: string): string =>
    process.platform === 'win32' ? `"${p}"` : `'${p.replaceAll("'", `'\\''`)}'`;
  const file = state.file_path ? quoted(state.file_path) : '<path>';
  return `\`openclaw totalreclaw import from ${state.source} --file ${file} --resume ${state.import_id}\``;
}

/** What a caller can see of a running import. */
export interface ImportWatch {
  /** The import runs now. `stop` leaves a state that a resume picks up. */
  started?(info: { importId: string; parts: number; minutes: number; resume: string; stop: () => void }): void;
  progress?(read: number, parts: number, stored: number): void;
  /** A step of the overview that is read before the first part. */
  planning?(step: number, steps: number): void;
  /** True once the user wants to stop: the part being stored is finished first. */
  stopRequested?(): boolean;
}

const STOPPED = 'Stopped before the end.';
const NOTHING_STORED = 'nothing could be stored';
const NOT_SENDABLE = 'Some memories were too large or unreadable and were left out.';

function stopImport(importId: string, claim: ImportClaim): void {
  const state = readImportState(importId);
  if (claim.stillMine() && state?.status === 'running') {
    writeImportState({ ...state, status: 'failed', errors: [...state.errors, `${STOPPED} Go on with ${resumeCommand(state)}.`] });
  }
  claim.release();
}

/**
 * Handle import_from calls (CLI subcommand path; was the totalreclaw_import_from
 * agent tool before Phase 3.2 retired the agent tools).
 *
 * Two paths:
 * 1. Pre-structured sources (Mem0, MCP Memory) — adapter returns facts directly,
 *    stored via storeExtractedFacts().
 * 2. Conversation-based sources (ChatGPT, Claude) — adapter returns conversation
 *    chunks, each chunk is passed through extractFacts() (the same LLM extraction
 *    pipeline used for auto-extraction), then stored via storeExtractedFacts().
 */
export async function handlePluginImportFrom(
  params: Record<string, unknown>,
  logger: OpenClawPluginApi['logger'],
  /** Puts the consent question to the user. Without it, nothing without a yes is sent. */
  ask?: (text: string) => Promise<ConsentAnswer>,
  watch?: ImportWatch,
): Promise<Record<string, unknown>> {
  // The id names files in the state folder: a plain name only.
  if (params.resume_id !== undefined && !isPlainImportId(params.resume_id)) {
    return { success: false, error: 'Invalid import id. Use the id that `import status` shows.' };
  }

  const startTime = Date.now();

  const source = params.source as string;
  const validSources = ['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini'];

  if (!source || !validSources.includes(source)) {
    return { success: false, error: `Invalid source. Must be one of: ${validSources.join(', ')}` };
  }

  // Generate import_id up front so dry-run responses and the import share it.
  const importId = (params.resume_id as string | undefined) ?? crypto.randomUUID();
  const before = params.resume_id ? readImportState(importId) : null;
  const statusAtStart = before?.status;
  // Set once the import really starts, so that a preview is not counted.
  let raised = false;

  try {
    const { getAdapter } = await import('../import-adapters/index.js');
    const adapter = getAdapter(source as import('../import-adapters/types.js').ImportSource);

    const parseResult = await adapter.parse({
      content: params.content as string | undefined,
      api_key: params.api_key as string | undefined,
      source_user_id: params.source_user_id as string | undefined,
      api_url: params.api_url as string | undefined,
      file_path: params.file_path as string | undefined,
    });

    const hasChunks = parseResult.chunks && parseResult.chunks.length > 0;
    const hasFacts = parseResult.facts && parseResult.facts.length > 0;

    if (parseResult.errors.length > 0 && !hasFacts && !hasChunks) {
      return {
        success: false,
        // A read error is our own words or the system's: no text of the file.
        error: [`Failed to parse ${adapter.displayName} data`,
          ...parseResult.errors.filter((e) => e.startsWith('Failed to read file: '))].join('. '),
        details: parseResult.errors,
      };
    }

    // Dry run: report what was parsed (chunks or facts)
    if (params.dry_run) {
      if (hasChunks) {
        const totalChunks = parseResult.chunks.length;
        const EXTRACTION_RATIO = 2.5; // avg facts per chunk, from empirical data
        const BATCH_SIZE = 25;
        const SECONDS_PER_BATCH = 45; // ~30s extraction + ~15s embed+store
        const estimatedFacts = Math.round(totalChunks * EXTRACTION_RATIO);
        const estimatedBatches = Math.ceil(totalChunks / BATCH_SIZE);
        const estimatedMinutes = Math.ceil(estimatedBatches * SECONDS_PER_BATCH / 60);

        return {
          success: true,
          dry_run: true,
          import_id: importId,
          source,
          total_chunks: totalChunks,
          total_messages: parseResult.totalMessages,
          estimated_facts: estimatedFacts,
          estimated_batches: estimatedBatches,
          estimated_minutes: estimatedMinutes,
          batch_size: BATCH_SIZE,
          preview: parseResult.chunks.slice(0, 5).map((c) => ({
            title: c.title,
            messages: c.messages.length,
            first_message: c.messages[0]?.text.slice(0, 100),
          })),
          ...(hasLongReply(parseResult.chunks) ? { long_replies: SHORTENED } : {}),
          note: `Estimated ${estimatedFacts} facts from ${totalChunks} chunks (~${estimatedMinutes} min). Confirm to start the import.` +
            (hasLongReply(parseResult.chunks) ? ` ${SHORTENED}` : ''),
          warnings: parseResult.warnings,
        };
      }
      return {
        success: true,
        dry_run: true,
        import_id: importId,
        source,
        total_found: parseResult.facts.length,
        preview: parseResult.facts.slice(0, 10).map((f) => ({
          type: f.type,
          text: f.text.slice(0, 100),
          importance: f.importance,
        })),
        warnings: parseResult.warnings,
      };
    }

    if (before && (before.status === 'completed' || (before.status === 'aborted' && before.unread_chunks?.length === 0))) {
      return {
        success: false,
        blocked: true,
        reason: 'already_finished',
        import_id: importId,
        error: before.status === 'completed' ? 'This import is already finished.' : 'This import was ended. Start a new one to import the file again.',
      };
    }
    const fileHash = hasChunks ? hashOf(parseResult.chunks) : undefined;
    if (before?.file_hash && before.file_hash !== fileHash) {
      return {
        success: false,
        blocked: true,
        reason: 'other_file',
        import_id: importId,
        error: OTHER_FILE,
      };
    }
    _runningImports++;
    raised = true;

    // ── Import plan gate (#911): import is a Pro feature on the managed
    // service. Runs after the dry run (free users can still preview) and
    // before any extraction or write. No plan source configured → plan
    // unknown → blocked (fail closed).
    let plan: Awaited<ReturnType<GetImportPlan>> = { managed: true, tier: null };
    if (_getImportPlan) {
      try {
        plan = await _getImportPlan();
      } catch (err) {
        logger.warn(`Import plan check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const gate = importTierGate(plan.managed, plan.tier);
    if (!gate.allowed) {
      return {
        success: false,
        blocked: true,
        reason: gate.reason,
        ...(gate.tier ? { tier: gate.tier } : {}),
        import_id: importId,
        error: importGateBlockedMessage(gate),
      };
    }
    if (plan.routingProblem) {
      return {
        success: false,
        blocked: true,
        reason: 'routing_unknown',
        import_id: importId,
        error: plan.routingProblem,
      };
    }

    if (hasChunks && !resolveLLMConfig()) {
      return {
        success: false,
        blocked: true,
        reason: 'no_model',
        import_id: importId,
        error: 'No model is configured for extraction, so nothing was read. Configure one and ' +
          (before ? `run ${resumeCommand(before)} again.` : 'start the import again.'),
      };
    }

    // A resume reads what the run before could not; none left is none. A state
    // without a hash and with other counts: all of it.
    const left = hasChunks && before?.total_chunks === parseResult.chunks.length
      && before.total_messages === parseResult.totalMessages && before.unread_chunks ? before : null;
    const toRead = left?.unread_chunks ?? (parseResult.chunks ?? []).map((_, i) => i);

    // ── The user's yes: nothing is sent or stored without it ──
    const target = modelTarget();
    if (hasChunks && !target) {
      return {
        success: false,
        blocked: true,
        reason: 'unknown_provider',
        import_id: importId,
        error: 'Cannot tell which model provider would get the text, so nothing was read. Check the model settings.',
      };
    }
    // A saved yes holds for the same file and provider. A run from before the
    // two were recorded goes on by itself, but is asked about by hand.
    const same = (saved: string | undefined, now: string | undefined) => saved === now || (!ask && saved === undefined);
    const savedYes = !!before?.disclosure_confirmed && same(before.file_hash, fileHash)
      && same(before.provider_host, target?.host);
    if (params.disclosure_confirmed !== true && !savedYes) {
      const conversations = parseResult.source_metadata?.conversations_count as number | undefined;
      const counts = hasChunks
        ? {
          ...(toRead.length === parseResult.chunks.length && conversations ? { conversations } : {}),
          total_chunks: toRead.length,
          total_messages: toRead.reduce((n, i) => n + parseResult.chunks[i].messages.length, 0),
        }
        : { total_found: parseResult.facts.length };
      const reply = ask ? await ask(consentText(counts, source, target?.label)) : 'no-terminal';
      if (reply !== 'yes') {
        return {
          success: false,
          blocked: true,
          reason: reply === 'no' ? 'declined' : 'consent_required',
          import_id: importId,
          ...counts,
          error: reply === 'no'
            ? 'The import was not started. Nothing was sent.'
            : 'Nothing was sent. This import needs a yes: the user runs the command in their own terminal' +
              `${before ? ` (${resumeCommand(before)})` : ''}, or the agent asks the user first and then adds --yes.` +
              (target ? ` The text would go to ${target.label}.` : ''),
        };
      }
    }

    // ── Path 1: Conversation chunks (ChatGPT, Claude, Gemini) ──
    // The call ends when the import does: OpenClaw closes a command's model and
    // plugin resources as soon as the command returns.
    if (hasChunks) {
      const totalChunks = parseResult.chunks.length;
      const BATCH_SIZE = 25;
      const SECONDS_PER_BATCH = 45;
      const estimatedBatches = Math.ceil(toRead.length / BATCH_SIZE);
      const estimatedMinutes = Math.ceil(estimatedBatches * SECONDS_PER_BATCH / 60);
      const estimatedTotalFacts = Math.round(totalChunks * 2.5);
      const now = new Date();

      const initialState: ImportState = {
        import_id: importId,
        source,
        status: 'running',
        started_at: now.toISOString(),
        last_updated: now.toISOString(),
        total_chunks: totalChunks,
        total_messages: parseResult.totalMessages,
        batch_done: 0,
        batch_total: estimatedBatches,
        facts_stored: left?.facts_stored ?? 0,
        facts_extracted: left?.facts_extracted ?? 0,
        file_hash: fileHash,
        unread_chunks: toRead,
        part_offsets: left?.part_offsets ?? {},
        sensitive_left_out: left?.sensitive_left_out ?? 0,
        dups_skipped: 0,
        errors: [],
        file_path: absoluteImportPath(params.file_path as string | undefined),
        estimated_total_facts: estimatedTotalFacts,
        estimated_minutes: estimatedMinutes,
        estimated_completion_iso: new Date(now.getTime() + estimatedBatches * SECONDS_PER_BATCH * 1000).toISOString(),
        disclosure_confirmed: true,
        provider_host: target?.host,
      };
      // One running copy per import (#970).
      const claim = claimImport(importId);
      const statusNow = readImportState(importId)?.status;
      if (!claim || (statusAtStart === 'running' && statusNow && statusNow !== 'running')) {
        claim?.release();
        return {
          success: false,
          blocked: true,
          reason: claim ? 'already_finished' : 'already_running',
          import_id: importId,
          error: claim ? `This import is already ${statusNow}.` : 'This import is already running.',
        };
      }
      if (ownImportRuns()) {
        claim.release();
        return {
          success: false,
          blocked: true,
          reason: 'already_running',
          import_id: importId,
          error: 'An import of a TotalReclaw export file is running. Run this one again when it ends.',
        };
      }
      try {
        writeImportState(initialState);
      } catch (err) {
        claim.release();
        throw err;
      }
      logger.info(`Import ${importId}: started (${totalChunks} chunks, ~${estimatedMinutes}min)`);

      try {
        watch?.started?.({
          importId,
          parts: toRead.length,
          minutes: estimatedMinutes,
          resume: resumeCommand(initialState),
          stop: () => stopImport(importId, claim),
        });
        return await handleChunkImport(
          parseResult.chunks, parseResult.totalMessages, source, logger, startTime, parseResult.warnings, importId, claim, watch,
        );
      } catch (err) {
        const msg = failureLabel(err);
        logger.warn(`Import ${importId}: failed: ${msg}`);
        const failedState = readImportState(importId);
        try {
          if (claim.stillMine() && failedState && failedState.status === 'running') {
            writeImportState({ ...failedState, status: 'failed', errors: [...failedState.errors, msg] });
          }
        } catch (writeErr) {
          logger.warn(`Import ${importId}: state not saved (${writeErr instanceof Error ? writeErr.name : typeof writeErr})`);
        }
        return {
          success: false,
          status: 'failed',
          import_id: importId,
          error: `Import failed: ${msg}. Go on with ${resumeCommand(initialState)}.`,
        };
      } finally {
        claim.release();
      }
    }

    // ── Path 2: Pre-structured facts (Mem0, MCP Memory) — direct store ──
    if (!hasFacts) {
      return { success: false, source, import_id: importId, error: 'Nothing to import was found. Check the file and the source name.' };
    }
    const extractedFacts: ExtractedFact[] = parseResult.facts.map((f) => ({
      text: f.text,
      type: f.type,
      importance: f.importance,
      action: 'ADD' as const,
    }));

    // Store in batches of 50. Stop on any batch failure to prevent
    // nonce zombies from blocking subsequent UserOps (AA25).
    let totalStored = 0;
    let storeError: string | undefined;
    let leftOut = 0;
    let notSendable = false;
    const batchSize = 50;

    // One import writes at a time, as for conversations.
    const claim = claimImport(importId);
    if (!claim || ownImportRuns()) {
      claim?.release();
      return {
        success: false,
        blocked: true,
        reason: 'already_running',
        import_id: importId,
        error: claim
          ? 'An import of a TotalReclaw export file is running. Run this one again when it ends.'
          : 'This import is already running.',
      };
    }
    try {
      for (let i = 0; i < extractedFacts.length; i += batchSize) {
        claim.progress();
        const batch = extractedFacts.slice(i, i + batchSize);
        if (modelTarget()?.host !== target?.host) {
          storeError = 'the model provider changed while the import ran; start it again to see where the text goes now';
          break;
        }
        try {
          const stored = await storeExtractedFacts(batch, logger, undefined, (n) => { leftOut += n; });
          totalStored += stored;

          logger.info(
            `Import progress: ${Math.min(i + batchSize, extractedFacts.length)}/${extractedFacts.length} processed, ${totalStored} stored`,
          );
        } catch (err: unknown) {
          if (isDroppedWrite(err)) {
            totalStored += (err as { stored?: number }).stored ?? 0;
            notSendable = true;
            continue;
          }
          storeError = nothingCanBeSaved() ? whyNothingIsSaved() : err instanceof Error ? err.message : String(err);
          logger.warn(`Import stopped at batch ${Math.floor(i / batchSize) + 1}: ${storeError}`);
          break; // Stop processing further batches
        }
      }
    } finally {
      claim.release();
    }

    if (notSendable && totalStored === 0) storeError ??= NOTHING_STORED;
    const importWarnings = [...parseResult.warnings];
    if (notSendable) importWarnings.push(NOT_SENDABLE);
    if (storeError) {
      importWarnings.push(`Import stopped early: ${storeError}`);
    }

    return {
      success: !storeError,
      ...(storeError ? { error: `Import stopped early: ${storeError}. Run the same import again.` } : {}),
      source,
      import_id: importId,
      total_found: parseResult.facts.length,
      imported: totalStored,
      skipped: parseResult.facts.length - totalStored,
      stopped_early: !!storeError,
      sensitive_left_out: leftOut,
      warnings: importWarnings,
      duration_ms: Date.now() - startTime,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Unknown error';
    logger.error(`Import failed: ${msg}`);
    return { success: false, error: `Import failed: ${msg}` };
  } finally {
    // Restore, don't clear: another import may really be running.
    if (raised) _runningImports--;
  }
}

// ---------------------------------------------------------------------------
// Smart Import — Two-Pass Pipeline (Profile + Triage)
// ---------------------------------------------------------------------------

// Lazy-load WASM for smart import functions (same pattern as crypto.ts /
// subgraph-store.ts). Goes through __cjsRequire (createRequire(import.meta.url))
// declared at the top of the file — bare `require()` is undefined under
// pure-ESM Node, see issue #124.
let _smartImportWasm: typeof import('@totalreclaw/core') | null = null;
export function getSmartImportWasm() {
  if (!_smartImportWasm) _smartImportWasm = __cjsRequire('@totalreclaw/core');
  return _smartImportWasm;
}

/**
 * Check whether the @totalreclaw/core WASM module exposes smart import functions.
 * Returns false if the module is an older version without smart import support.
 */
function hasSmartImportSupport(): boolean {
  try {
    const wasm = getSmartImportWasm();
    return typeof wasm.chunksToSummaries === 'function' &&
      typeof wasm.buildProfileBatchPrompt === 'function' &&
      typeof wasm.parseProfileBatchResponse === 'function' &&
      typeof wasm.buildTriagePrompt === 'function' &&
      typeof wasm.parseTriageResponse === 'function' &&
      typeof wasm.enrichExtractionPrompt === 'function';
  } catch {
    return false;
  }
}

// SmartImportContext — extracted to ./runtime/types.ts (imported above).

/**
 * Run the smart import two-pass pipeline: profile the user from conversation
 * summaries, then triage chunks as EXTRACT or SKIP.
 *
 * All prompt construction and response parsing happens in @totalreclaw/core WASM.
 * LLM calls use the plugin's existing chatCompletion() function.
 *
 * Returns null if smart import is unavailable (old WASM, no LLM config, etc.)
 * so the caller can fall back to blind extraction.
 */
async function runSmartImportPipeline(
  chunks: import('../import-adapters/types.js').ConversationChunk[],
  logger: { info: (msg: string) => void; warn: (msg: string) => void },
  progress: () => void = () => {},
  stopped: () => boolean = () => false,
): Promise<SmartImportContext | null> {
  // Guard: WASM must have smart import functions
  if (!hasSmartImportSupport()) {
    logger.info('Smart import: WASM module does not support smart import, falling back to blind extraction');
    return null;
  }

  // Guard: LLM must be available
  const llmConfig = resolveLLMConfig();
  if (!llmConfig) {
    logger.info('Smart import: no LLM available, falling back to blind extraction');
    return null;
  }

  const pipelineStart = Date.now();
  const wasm = getSmartImportWasm();

  try {
    // Step 0: Convert chunks to compact summaries (first + last message)
    const wasmChunks = chunks.map((c, i) => ({
      index: i,
      title: c.title || 'Untitled',
      messages: c.messages.map((m) => ({ role: m.role, content: m.text })),
      timestamp: c.timestamp || null,
    }));
    const summaries = wasm.chunksToSummaries(JSON.stringify(wasmChunks));
    const summariesJson = JSON.stringify(summaries);

    // Step 1: Build user profile (batch summarize -> merge)
    const PROFILE_BATCH_SIZE = 50;
    const profileStart = Date.now();
    const partials: unknown[] = [];

    for (let i = 0; i < summaries.length; i += PROFILE_BATCH_SIZE) {
      if (stopped()) return null;
      progress();
      const batch = summaries.slice(i, i + PROFILE_BATCH_SIZE);
      const prompt = wasm.buildProfileBatchPrompt(JSON.stringify(batch));
      const response = await chatCompletion(llmConfig, [
        { role: 'user', content: prompt },
      ], { maxTokens: 2048, temperature: 0 });

      if (!response) {
        logger.warn(`Smart import: LLM returned empty response for profile batch ${Math.floor(i / PROFILE_BATCH_SIZE) + 1}`);
        continue;
      }

      const partial = wasm.parseProfileBatchResponse(response);
      partials.push(partial);
    }

    if (partials.length === 0) {
      logger.warn('Smart import: no profile batches produced, falling back to blind extraction');
      return null;
    }

    let profile: unknown;
    if (partials.length === 1) {
      // Single batch — skip merge, promote partial to full profile
      // parseProfileBatchResponse returns a PartialProfile; convert to UserProfile shape
      const p = partials[0] as Record<string, unknown>;
      profile = {
        identity: p.identity ?? null,
        themes: p.themes ?? [],
        projects: p.projects ?? [],
        stack: p.stack ?? [],
        decisions: p.decisions ?? [],
        interests: p.interests ?? [],
        skip_patterns: p.skip_patterns ?? [],
      };
    } else {
      const mergePrompt = wasm.buildProfileMergePrompt(JSON.stringify(partials));
      const mergeResponse = await chatCompletion(llmConfig, [
        { role: 'user', content: mergePrompt },
      ], { maxTokens: 2048, temperature: 0 });

      if (!mergeResponse) {
        logger.warn('Smart import: LLM returned empty response for profile merge, falling back to blind extraction');
        return null;
      }

      profile = wasm.parseProfileResponse(mergeResponse);
    }

    const profileJson = JSON.stringify(profile);
    const profileDuration = Date.now() - profileStart;

    const p = profile as Record<string, unknown>;
    const themeCount = Array.isArray(p.themes) ? p.themes.length : 0;
    const skipPatternCount = Array.isArray(p.skip_patterns) ? p.skip_patterns.length : 0;
    logger.info(
      `Smart import: profile built in ${profileDuration}ms (themes=${themeCount}, skip_patterns=${skipPatternCount})`,
    );

    // Step 1.5: Chunk triage (EXTRACT or SKIP)
    const triageStart = Date.now();
    const allDecisions: Array<{ chunk_index: number; decision: string; reason: string }> = [];
    const TRIAGE_BATCH_SIZE = 50;

    for (let i = 0; i < summaries.length; i += TRIAGE_BATCH_SIZE) {
      if (stopped()) return null;
      progress();
      const batch = summaries.slice(i, i + TRIAGE_BATCH_SIZE);
      const triagePrompt = wasm.buildTriagePrompt(profileJson, JSON.stringify(batch));
      const triageResponse = await chatCompletion(llmConfig, [
        { role: 'user', content: triagePrompt },
      ], { maxTokens: 4096, temperature: 0 });

      if (!triageResponse) {
        logger.warn(`Smart import: LLM returned empty response for triage batch ${Math.floor(i / TRIAGE_BATCH_SIZE) + 1}, defaulting to EXTRACT`);
        // Default all chunks in this batch to EXTRACT
        for (let j = i; j < Math.min(i + TRIAGE_BATCH_SIZE, summaries.length); j++) {
          allDecisions.push({ chunk_index: j, decision: 'EXTRACT', reason: 'triage LLM unavailable' });
        }
        continue;
      }

      const batchDecisions = wasm.parseTriageResponse(triageResponse) as Array<{
        chunk_index: number;
        decision: string;
        reason: string;
      }>;
      allDecisions.push(...batchDecisions);
    }

    const triageDuration = Date.now() - triageStart;

    const extractCount = allDecisions.filter((d) => d.decision !== 'SKIP').length;
    const skipCount = allDecisions.filter((d) => d.decision === 'SKIP').length;
    logger.info(
      `Smart import: triage complete in ${triageDuration}ms (extract=${extractCount}, skip=${skipCount}, total=${chunks.length})`,
    );

    // Step 2: Build enriched system prompt for extraction
    const enrichedSystemPrompt = wasm.enrichExtractionPrompt(profileJson, EXTRACTION_SYSTEM_PROMPT);

    const totalDuration = Date.now() - pipelineStart;
    logger.info(`Smart import: pipeline complete in ${totalDuration}ms`);

    return {
      profileJson,
      decisions: allDecisions,
      enrichedSystemPrompt,
      extractCount,
      skipCount,
      durationMs: totalDuration,
    };
  } catch (err) {
    // The name only: the profile and triage parsers read what the model wrote.
    const name = err instanceof Error ? err.name : typeof err;
    logger.warn(`Smart import: pipeline failed (${name}), falling back to blind extraction`);
    return null;
  }
}

/**
 * Check if a chunk should be skipped based on triage decisions.
 * If no decision exists for the chunk index, defaults to EXTRACT (safe default).
 */
function isChunkSkipped(
  chunkIndex: number,
  decisions: Array<{ chunk_index: number; decision: string }>,
): { skipped: boolean; reason: string } {
  const decision = decisions.find((d) => d.chunk_index === chunkIndex);
  if (decision && decision.decision === 'SKIP') {
    return { skipped: true, reason: (decision as { reason?: string }).reason || 'triage: skip' };
  }
  return { skipped: false, reason: '' };
}

const takenOver = (importId: string | undefined): Record<string, unknown> => ({
  success: false,
  import_id: importId,
  reason: 'taken_over',
  error: `Another process runs this import now. See \`openclaw totalreclaw import status --id ${importId}\`.`,
});

/**
 * Process conversation chunks through LLM extraction and store results.
 *
 * Each chunk is passed to extractFacts() — the same extraction pipeline used
 * for auto-extraction during live conversations. This ensures import quality
 * matches conversation extraction quality.
 */
async function handleChunkImport(
  chunks: import('../import-adapters/types.js').ConversationChunk[],
  totalMessages: number,
  source: string,
  logger: OpenClawPluginApi['logger'],
  startTime: number,
  warnings: string[],
  importId?: string,
  claim?: ImportClaim,
  watch?: ImportWatch,
): Promise<Record<string, unknown>> {
  const stateAtStart = importId ? readImportState(importId) : null;
  let totalExtracted = stateAtStart?.facts_extracted ?? 0;
  let totalStored = stateAtStart?.facts_stored ?? 0;
  const todo = stateAtStart?.unread_chunks ?? chunks.map((_, i) => i);
  const unread = new Set(todo);
  let leftOut = stateAtStart?.sensitive_left_out ?? 0;
  let chunksProcessed = 0;
  let chunksSkipped = 0;
  const resolvedImportId = importId ?? crypto.randomUUID();

  let storeError: string | undefined;
  let notSendable = false;
  // The yes was for one provider: no more text once it is another.
  const agreed = stateAtStart?.provider_host;
  const providerChanged = (): boolean => agreed !== undefined && modelTarget()?.host !== agreed;
  let otherProvider = false;

  const offsets: Record<string, number> = { ...stateAtStart?.part_offsets };
  const aborted = (): boolean => !!importId && readImportState(importId)?.status === 'aborted';
  const tell = (): void => watch?.progress?.(todo.length - unread.size, todo.length, totalStored);
  /** Why the last part that was not read failed: a code, never text. */
  let notRead = 'not_read';

  const stopRequested = (): boolean => !!watch?.stopRequested?.();
  const halted = (): boolean => stopRequested() || aborted();

  // --- Smart Import: Profile + Triage, of what is left to read ---
  // One profile and one triage call for each 50 parts.
  const steps = 2 * Math.ceil(todo.length / 50);
  let step = 0;
  const smartCtx = await runSmartImportPipeline(todo.map((i) => chunks[i]), logger, () => {
    claim?.progress();
    watch?.planning?.(++step, steps);
  }, stopRequested);

  const CHUNKS_PER_BATCH = 25;

  // After every part, so that a resume or a crash never sends a stored part again.
  const save = (): void => {
    if (!importId || (claim && !claim.stillMine())) return;
    try {
      const live = readImportState(importId);
      if (!live) return;
      const done = Math.floor((todo.length - unread.size) / CHUNKS_PER_BATCH);
      const elapsed = Date.now() - new Date(live.started_at).getTime();
      const msPerBatch = done > 0 ? elapsed / done : 45_000;
      writeImportState({
        ...live,
        batch_done: done,
        facts_stored: totalStored,
        facts_extracted: totalExtracted,
        unread_chunks: [...unread],
        part_offsets: offsets,
        sensitive_left_out: leftOut,
        estimated_completion_iso: new Date(Date.now() + ((live.batch_total || 1) - done) * msPerBatch).toISOString(),
      });
    } catch (err) {
      logger.warn(`Import ${importId}: progress not saved (${err instanceof Error ? err.name : typeof err})`);
    }
  };

  for (const [position, i] of todo.entries()) {
    claim?.progress();
    // Another process took the import over (this one was silent too long).
    if (claim && !claim.stillMine()) {
      logger.warn(`Import ${importId}: another process runs this import now, stopping`);
      return takenOver(importId);
    }

    // Check abort flag from state file before each chunk (another command can cancel this import).
    if (halted()) {
      logger.info(`Import ${importId}: stopping before chunk ${i + 1}/${chunks.length}`);
      break;
    }

    const chunk = chunks[i];
    chunksProcessed++;

    // Smart import: skip chunks triaged as SKIP. Not one that is read in part.
    if (smartCtx && !offsets[i]) {
      const { skipped } = isChunkSkipped(position, smartCtx.decisions);
      if (skipped) {
        logger.info(
          `Import: skipping chunk ${chunksProcessed}/${chunks.length} (triage: skip)`,
        );
        chunksSkipped++;
        unread.delete(i);
        tell();
        continue;
      }
    }

    logger.info(
      `Import: extracting facts from chunk ${i + 1}/${chunks.length}`,
    );

    // One model call reads a limited length: the chunk goes in parts, as in the
    // live capture. 'full' mode extracts ALL valuable memories of a part.
    const messages = toParts(chunk.messages, chunk.timestamp);
    let at = offsets[i] ?? 0;
    while (at < messages.length && !halted() && (!claim || claim.stillMine())) {
      const { batch, read } = readBatch(messages.slice(at), messageToText);
      if (read <= 0) break; // no progress: the chunk stays unread
      if (providerChanged()) { otherProvider = true; break; }
      let facts: ExtractedFact[];
      // Counted only once the part is stored: else it is read and counted again.
      let partLeftOut = 0;
      try {
        facts = await extractFacts(
          batch,
          'full',
          undefined, // no existing memories for dedup during import
          smartCtx?.enrichedSystemPrompt, // profile-enriched extraction prompt
          undefined,
          { allMessages: true },
        );
      } catch (err) {
        // The chunk stays unread: a resume reads it again.
        notRead = failureLabel(err);
        logger.warn(`Import: chunk ${i + 1}/${chunks.length} not read: ${notRead}`);
        break;
      }
      claim?.progress();
      // An import only adds. The text of a file or a chat must not remove or
      // replace a stored memory, whatever the model makes of it.
      facts = facts
        .filter((f) => f.action !== 'DELETE')
        .map(({ existingFactId: _, ...f }) => ({ ...f, action: f.action === 'UPDATE' ? 'ADD' : f.action }));

      if (facts.length > 0) {
        try {
          // Store through the normal pipeline (dedup, encrypt, store).
          // storeExtractedFacts throws on batch failure to prevent nonce zombies.
          const stored = await storeExtractedFacts(facts, logger, undefined, (n) => { partLeftOut += n; });
          totalStored += stored;
          logger.info(
            `Import chunk ${i + 1}/${chunks.length}: extracted ${facts.length} facts, stored ${stored}`,
          );
          // After the store: a part that failed is extracted and counted again.
          totalExtracted += facts.length;
        } catch (err: unknown) {
          totalStored += (err as { stored?: number }).stored ?? 0;
          // A write the relay cannot take stays out; the import goes on.
          if (!isDroppedWrite(err)) {
            storeError = nothingCanBeSaved() ? whyNothingIsSaved() : err instanceof Error ? err.message : String(err);
            logger.warn(`Import stopped at chunk ${i + 1}/${chunks.length}: ${storeError}`);
            break;
          }
          notSendable = true;
          totalExtracted += facts.length;
        }
      }
      at += read;
      leftOut += partLeftOut;
      offsets[i] = at;
      // With the last part, the chunk is saved as read.
      if (at >= messages.length) {
        unread.delete(i);
        delete offsets[i];
      }
      save();
      tell();
    }
    if (storeError || otherProvider) break; // Stop processing further chunks — a zombie UserOp may block writes
    // A chunk with nothing left to read; one that was read is saved above.
    if (unread.has(i) && at >= messages.length) {
      unread.delete(i);
      delete offsets[i];
      save();
    }
  }

  // Refused, and not one memory stored: the whole of it is left for a resume.
  if (notSendable && totalStored === 0 && !aborted()) {
    storeError ??= NOTHING_STORED;
    for (const i of todo) {
      unread.add(i);
      delete offsets[i];
    }
    totalExtracted = stateAtStart?.facts_extracted ?? 0;
  }

  const missing = [...unread];
  const record = importId ? readImportState(importId) : null;
  const userStopped = stopRequested() && missing.length > 0 && record?.status !== 'aborted';
  const missingMessage = !record || missing.length === 0 ? null
    : userStopped ? `${STOPPED} Go on with ${resumeCommand(record)}.`
    : record.status !== 'aborted' ? `${unreadMessage(record, missing)} Reason: ${notRead}.`
      : `Stopped by you. ${missing.length} of ${chunks.length} parts were not read. Read them with ${resumeCommand(record)}.`;
  const changedMessage = otherProvider && record
    ? `The model provider changed while the import ran, so it stopped. ${resumeCommand(record)} says where the text goes now and asks again.`
    : null;
  if (changedMessage) warnings.push(changedMessage);
  if (missingMessage) warnings.push(missingMessage);
  const leftOutMessage = leftOut === 0 ? null
    : leftOut === 1 ? '1 text was left out because it looks like a password, key or card number.'
      : `${leftOut} texts were left out because they look like passwords, keys or card numbers.`;
  if (leftOutMessage) warnings.push(leftOutMessage);
  const shortenedMessage = hasLongReply(chunks) ? SHORTENED : null;
  if (shortenedMessage) warnings.push(shortenedMessage);

  if (totalExtracted === 0 && chunks.length > 0 && missing.length === 0 && chunksSkipped < chunks.length) {
    warnings.push(
      `Processed ${chunks.length} conversation chunks (${totalMessages} messages) but the LLM ` +
      `did not extract any facts worth storing. This can happen if the conversations are mostly ` +
      `generic/ephemeral content without personal facts, preferences, or decisions.`,
    );
  }

  if (notSendable) warnings.push(NOT_SENDABLE);
  if (storeError) {
    warnings.push(`Import stopped early: ${storeError}.`);
  }

  // Final state file write. A copy that was taken over
  // during its last chunk leaves the state to the new owner.
  if (claim && !claim.stillMine()) {
    logger.warn(`Import ${importId}: another process runs this import now, stopping`);
    return takenOver(importId);
  }
  const status = storeError ? 'failed' : aborted() ? 'aborted' : missing.length > 0 ? 'failed' : 'completed';
  const reason = status !== 'failed' ? undefined
    : storeError ? `Import stopped early: ${storeError}.${record ? ` Go on with ${resumeCommand(record)}.` : ''}`
      : userStopped ? missingMessage!
        : changedMessage ?? `${missing.length === chunks.length ? 'Nothing was read' : 'Not everything was read'}. ${missingMessage ?? `Reason: ${notRead}.`}`;
  const error = reason && totalStored > 0 ? `${reason} Facts stored: ${totalStored}.` : reason;
  if (importId) {
    const finalState = readImportState(importId);
    if (finalState) {
      writeImportState({
        ...finalState,
        status,
        batch_done: finalState.batch_total,
        facts_stored: totalStored,
        facts_extracted: totalExtracted,
        unread_chunks: missing,
        part_offsets: offsets,
        sensitive_left_out: leftOut,
        errors: [...finalState.errors, ...[storeError, changedMessage, missingMessage, leftOutMessage, shortenedMessage].filter((line): line is string => !!line)],
      });
    }
  }

  return {
    success: status !== 'failed',
    status,
    ...(error ? { error } : {}),
    source,
    import_id: resolvedImportId,
    total_chunks: chunks.length,
    chunks_processed: chunksProcessed,
    chunks_skipped: chunksSkipped,
    total_messages: totalMessages,
    facts_extracted: totalExtracted,
    imported: totalStored,
    skipped: totalExtracted - totalStored,
    stopped_early: !!storeError,
    smart_import: smartCtx ? {
      profile_duration_ms: smartCtx.durationMs,
      extract_count: smartCtx.extractCount,
      skip_count: smartCtx.skipCount,
    } : null,
    warnings,
    duration_ms: Date.now() - startTime,
  };
}

// ---------------------------------------------------------------------------
// Import status + abort handlers
// ---------------------------------------------------------------------------

export async function handleImportStatus(
  params: Record<string, unknown>,
  logger: OpenClawPluginApi['logger'],
): Promise<Record<string, unknown>> {
  const importId = params.import_id as string | undefined;

  if (importId === '') return { error: 'Invalid import id. Use the id that `import status` shows.' };

  let state: ImportState | null;
  if (importId) {
    state = readImportState(importId);
    if (!state) return { error: `No import found with id: ${importId}` };
  } else {
    // Else the newest one that still has parts to read.
    const newest = listAllImportStates()[0];
    state = readMostRecentActiveImport() ?? (newest?.status === 'failed' && newest.unread_chunks?.length ? newest : null);
    if (!state) return { status: 'no_active_import', message: 'No active import found. Start one with `openclaw totalreclaw import from <source>` on the gateway host. (Auto-resume still picks up running imports on gateway restart.)' };
  }

  // A running import that no live copy holds was killed (or stopped moving):
  // mark it failed and say how to go on. A live copy keeps it (#970).
  const claim = state.status === 'running' ? claimImport(state.import_id) : null;
  let stale = false;
  if (claim) {
    try {
      state = readImportState(state.import_id) ?? state;
      stale = state.status === 'running';
      if (stale) {
        writeImportState({ ...state, status: 'failed', errors: [...state.errors, isImportStale(state) ? 'Stale: no progress in 1h' : 'The import is no longer running.'] });
      }
    } finally {
      claim.release();
    }
  }
  if (stale) {
    logger.info(`Import ${state.import_id}: marked failed, no copy runs it`);
    return {
      import_id: state.import_id,
      status: 'failed',
      stale: true,
      facts_stored: state.facts_stored,
      message: `The import stopped before its end. Resume it with ${resumeCommand(state)} on the gateway host.`,
      resume_id: state.import_id,
    };
  }

  const now = Date.now();
  const elapsedMs = now - new Date(state.started_at).getTime();
  const secPerBatch = state.batch_done > 0 ? elapsedMs / 1000 / state.batch_done : 45;
  const remaining = Math.max(0, state.batch_total - state.batch_done);
  const etaSeconds = state.status === 'running' ? Math.round(remaining * secPerBatch) : 0;

  return {
    import_id: state.import_id,
    status: state.status,
    batch_done: state.batch_done,
    batch_total: state.batch_total,
    facts_stored: state.facts_stored,
    dups_skipped: state.dups_skipped,
    eta_seconds: etaSeconds,
    completion_iso: state.status === 'running'
      ? new Date(now + etaSeconds * 1000).toISOString()
      : state.last_updated,
    source: state.source,
    started_at: state.started_at,
    errors: state.errors,
    // Failed without the sentence (stale, or a crash of the task): the command.
    ...(state.status === 'failed' && state.unread_chunks?.length
      && !state.errors.some((e) => e.startsWith('Could not read') || e.startsWith(STOPPED) || e === OTHER_FILE)
      ? { message: unreadMessage(state, state.unread_chunks) }
      : {}),
  };
}

export async function handleImportAbort(
  params: Record<string, unknown>,
  logger: OpenClawPluginApi['logger'],
): Promise<Record<string, unknown>> {
  const importId = params.import_id as string | undefined;
  if (!importId) return { error: 'import_id is required' };

  const state = readImportState(importId);
  if (!state) return { error: `No import found with id: ${importId}` };

  if (state.status === 'aborted') {
    return { aborted: true, idempotent: true, import_id: importId, facts_already_stored: state.facts_stored };
  }
  if (state.status === 'completed') {
    return { error: 'Import already completed — nothing to abort', import_id: importId, facts_stored: state.facts_stored };
  }

  // A failed import is ended for good: nothing of it is read later.
  if (state.status === 'failed') {
    const message = `Ended by you. ${state.unread_chunks?.length ?? state.total_chunks} of ${state.total_chunks} parts were not read.`;
    writeImportState({
      ...state,
      status: 'aborted',
      unread_chunks: [],
      errors: [...state.errors.filter((e) => !e.startsWith('Could not read') && !e.startsWith(STOPPED)), message],
    });
    return { aborted: true, import_id: importId, facts_already_stored: state.facts_stored, message };
  }

  writeImportState({ ...state, status: 'aborted' });
  logger.info(`Import ${importId}: abort requested (${state.facts_stored} facts already stored)`);

  return {
    aborted: true,
    import_id: importId,
    facts_already_stored: state.facts_stored,
    message: 'Import abort requested. A running import stops before its next part. Already-stored facts are kept.',
  };
}
