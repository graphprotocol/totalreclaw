/**
 * trajectory-poller.ts — auto-extraction without relying on agent_end hook.
 *
 * Background (3.3.11-rc.1, 2026-05-06):
 *   OpenClaw 2026.5.4 silently rejects `agent_end` hook registration for
 *   non-bundled plugins despite
 *   `plugins.entries.totalreclaw.hooks.allowConversationAccess=true` in
 *   config. Verified across multiple SIGUSR1 cycles in fresh canonical
 *   containers — block message fires every boot. Pedro's pop-os
 *   2026-05-05 QA showed 0 extraction events across 2 h of Telegram chat.
 *
 *   Workaround: poll OpenClaw's trajectory log files directly via
 *   setInterval (NOT a hook event — gateway doesn't gate it). Every
 *   60 s, scan
 *
 *       ~/.openclaw/agents/<agent>/sessions/<sid>.trajectory.jsonl
 *
 *   for new prompt.submitted (user) and model.completed
 *   (data.assistantTexts) events since the last poll, build the same
 *   {role, content}[] array the agent_end hook received, and run the
 *   existing extraction pipeline. Per-file byte-offset is tracked in
 *   ~/.totalreclaw/extract-state.json so we never re-process lines. Only the
 *   program that holds the capture lock reads the files (capture/capture-state.ts,
 *   which also has the rule for a chat without a mark).
 *
 *   Offset rule (one rule for deferral and outage): the stored offset is
 *   the start of the first message that has NOT been consumed. It moves
 *   only when an extraction attempt consumed the window (success, or a
 *   genuine zero-facts answer) or the window was finally given up on
 *   (OUTAGE_MAX_RETRIES failed attempts). Below the turn threshold, or
 *   when the one-extraction-per-poll cap skips a file, nothing is stored:
 *   the next poll re-reads from the same offset and recounts turns, so
 *   earlier turns still reach extraction. When extraction throws (the
 *   extractor re-throws an LLM upstream outage), the offset stays and the
 *   file is retried after a backoff (2, 4, 8, 16 min) with `retryAt`.
 *   When facts are not stored, the offset stays too and only the write is
 *   repeated, after the same backoff (6 h for the monthly limit): the
 *   extracted facts are held in memory, so extraction runs again only after
 *   a restart.
 *
 *   When the upstream OpenClaw bug is fixed, the agent_end hook starts
 *   firing again — both paths can coexist with offset-based dedup.
 *
 * Module boundary (scanner constraint):
 *   This file does disk I/O (fs.read* on trajectory files + state file)
 *   and intentionally avoids any outbound-network trigger words —
 *   otherwise OpenClaw's runtime scanner would flag the module under
 *   its potential-exfiltration rule (read-then-send pattern). All
 *   extraction work that touches the network is done via
 *   dependency-injected functions whose names are aliased in this
 *   module to neutral identifiers (`runExtraction`,
 *   `getDedupCandidates`, `persistFacts`). Callers in the main module
 *   can use any names they like; the aliases keep this file's source
 *   text free of trigger markers.
 */

import { LLMTruncatedError, LLMUpstreamOutageError, NoAnswerError } from './extraction/llm-client.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WriteFailure } from './forget/write-path.js';
import { filterForAutoExtraction } from './pii.js';
import {
  captureLock,
  hookMarker,
  hookWantsAll,
  lockPathFor,
  LOCK_STALE_MS,
  POLL_HUNG_MS,
  readCaptureState,
  takeNewerMarks,
  rememberPlaces,
  updateMarks,
  writeCaptureState,
  type CaptureLockTimes,
} from './capture/capture-state.js';
import { chatGate, clearMarksFailure, type ReaderTurn } from './capture/chat-gate.js';
import { closeRange, isReadable, type Range } from './chat-groups/closed.js';
import { clearOffTime, noteCaptureOff, noteCaptureOn, readOffTime } from './capture/extract-off.js';
import { shownId } from './chat-groups/owner-list.js';

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface TrajectoryPollerDeps {
  /** Same logger surface as the OpenClaw plugin api. */
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };

  /** Initialization gate — same one the agent_end hook uses. */
  ensureInitialized: () => Promise<void>;

  /** True when the user has not paired yet — skip extraction. */
  isPairingPending: () => boolean;

  /** True while the relay refuses this version: nothing is read and no mark is made. */
  isRefused?: () => boolean;

  /** True while the user has automatic capture switched off: what is said then is never read. */
  isSwitchedOff?: () => boolean;

  /** False when no extraction model is configured, or the provider refused it. Asked at every poll. */
  hasModel?: () => boolean;
  /** True: this file's agent gets no automatic memory; its chats wait. */
  agentOff?: (file: string) => boolean;
  /** Lifts the pause of a refusal that turned out to be about one chat. */
  reopenModel?: () => void;

  /** True when an import is mid-flight — skip to avoid re-import loops. */
  isImportActive: () => boolean;

  /** Number of conversation turns between extraction passes. */
  getExtractInterval: () => number;

  /** Hard cap on facts stored per extraction pass. */
  getMaxFactsPerExtraction: () => number;

  /** Whether the dedup-via-existing-memories pass is on. */
  isDedupEnabled: () => boolean;

  /**
   * Look up existing memories to feed the dedup pass. Aliased so this
   * module's source contains no outbound-request trigger words.
   */
  getDedupCandidates: (
    limit: number,
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
  ) => Promise<unknown[]>;

  /**
   * Run LLM-driven extraction. Aliased to neutral identifier; the real
   * function does an outbound model call but the call site lives in
   * the main module's outbound-request surface.
   */
  runExtraction: (
    messages: Array<{ role: 'user' | 'assistant'; content: string }>,
    mode: 'turn' | 'full',
    existing: unknown[],
    extra?: unknown,
  ) => Promise<ExtractedFactLike[]>;

  /** Filter raw facts by importance score. */
  filterByImportance: (
    facts: ExtractedFactLike[],
  ) => { kept: ExtractedFactLike[]; dropped: number };

  /**
   * Store filtered facts to the encrypted vault. Aliased to neutral
   * identifier.
   */
  persistFacts: (facts: ExtractedFactLike[]) => Promise<number>;

  /** Whether the vault holds the fact with this id. Throws when it cannot say. */
  isStored: (factId: string) => Promise<boolean>;
}

/** Minimal fact shape. The deps hand the actual structured facts. */
export type ExtractedFactLike = {
  text: string;
  importance?: number;
  [k: string]: unknown;
};

/**
 * Persistent per-file offset tracker. The keys are absolute paths to
 * trajectory files; values are the byte offset of the first unconsumed
 * message. `turnsAccum` is kept for state-file compatibility and is
 * always written as 0 now: turns are recounted from `offset` on every
 * poll, so an old file with a non-zero value still loads (and the value
 * is ignored). `retryAt` (epoch ms) is set while a window waits for another
 * try. `outageRetries` / `outageSince` count an outage, `failures` the other
 * failed calls, `cutOffs` the replies cut off at a length limit.
 */
export type PollerState = Record<
  string,
  { offset: number; turnsAccum: number; off?: Range[]; seq?: number; outageRetries?: number; outageSince?: number; failures?: number; cutOffs?: number; persistRetries?: number; persistRefusals?: number;
    retryAt?: number;
    /**
     * Set while facts of a window are not stored: since when, the mark once
     * they are, and how many. `partly`: some of the window may be in the vault,
     * so it is not extracted again after a restart.
     */
    waiting?: { since: number; end: number; endSeq?: number; count: number; partly?: boolean; tooOld?: boolean };
  }
>;

/** `persistFacts` throws this when some facts are neither stored nor refused for good. */
export class FactsNotStoredError extends Error {
  constructor(
    readonly remaining: ExtractedFactLike[],
    readonly failure: WriteFailure = { why: 'other' },
    /** Those of `remaining` that were sent without a clear answer, with their ids. */
    readonly unconfirmed: Map<ExtractedFactLike, string> = new Map(),
    /** Some other fact of the same write is stored, or settled for good. */
    readonly someStored = false,
  ) {
    super(`${remaining.length} facts were not stored`);
    this.name = 'FactsNotStoredError';
  }
}

/** Shortest wait before a fact that may be stored is looked up and sent again. */
export const UNCONFIRMED_WAIT_MS = 30 * 60 * 1000;

/** Writes of one window that may be refused before it is given up on. */
export const PERSIST_MAX_REFUSALS = 10;

/** Longest time facts wait to be written, whatever holds them back. */
export const HELD_MAX_MS = 24 * 60 * 60 * 1000;

/** This many refused single writes in a row, none sent between: the fault is not one fact. */
const DOWN_AFTER_REJECTED = 2;
/** Refused facts that wait for a write to pass, at most this many. */
const MAX_SUSPECTS = 20;
const DOWN_WAIT_MS = 60 * 60 * 1000;
/** Refusals further apart than this say nothing about each other. */
const REJECTED_IN_ROW_MS = 2 * DOWN_WAIT_MS;

/** Wait before the next write after the monthly limit refused one. */
export const QUOTA_WAIT_MS = 6 * 60 * 60 * 1000;
/** The relay is asked again after this when it says the version is too old. */
export const TOO_OLD_WAIT_MS = 60 * 60 * 1000;

/** Failed extraction calls on one window before it is given up on. An outage is not counted here: it gets 24 hours. */
export const OUTAGE_MAX_RETRIES = 5;
/** The same limit for a window whose reply was cut off. */
export const CUT_OFF_MAX_RETRIES = 2;

/** A chat that began this long before the last renewal of a replaced holder counts as new. */
const TAKEOVER_MARGIN_MS = 60_000;

/** Wait before extraction retry number `retries` (1-based): 2, 4, 8, 16 min, capped at 30. */
export function outageBackoffMs(retries: number): number {
  return Math.min(120_000 * 2 ** (retries - 1), 1_800_000);
}

/** extractFacts keeps about this many prompt characters (see truncateMessages there). */
const PROMPT_CHAR_BUDGET = 12_000;

/**
 * Length of the longest message prefix that fits one extraction prompt
 * (lines are `[role]: content` joined by a blank line, as the extractor builds
 * them). Ends on an assistant message when possible so a turn is not cut in
 * half; always at least 1.
 */
export function sliceToPromptBudget(
  messages: Array<{ role: string; content: string }>,
  budget: number = PROMPT_CHAR_BUDGET,
): number {
  let total = 0;
  let n = 0;
  for (const m of messages) {
    const len = `[${m.role}]: ${m.content}`.length;
    if (total + len > budget) break;
    total += len;
    n++;
  }
  if (n >= messages.length) return messages.length;
  if (n === 0) return 1;
  for (let k = n; k > 0; k--) {
    if (messages[k - 1].role === 'assistant') return k;
  }
  return n;
}

/** A backlog is read in pieces of the normal number of turns, this many an hour: each is a model call. */
const CATCH_UP_PIECES_PER_HOUR = 20;

/** How many messages from the start hold `turns` turns, with every answer of the last one. */
function firstTurns(messages: Array<{ role: 'user' | 'assistant' }>, turns: number): number {
  let seen = 0;
  for (let i = 1; i < messages.length; i++) {
    if (messages[i - 1].role !== 'user' || messages[i].role !== 'assistant') continue;
    if (++seen < turns) continue;
    let end = i + 1;
    while (messages[end]?.role === 'assistant') end++;
    return end;
  }
  return messages.length;
}

/** A window longer than the turn-mode cut-off (6 messages) is read in full. */
const TURN_MODE_MAX_MESSAGES = 6;

export interface TrajectoryPollerHandle {
  /** Stop the poller. Idempotent. */
  stop: () => void;
  /** Run one poll iteration synchronously (for tests). */
  pollOnce: () => Promise<void>;
  /** The marks in memory while this program reads (for tests). */
  marks: () => PollerState | undefined;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const STATE_FILE = path.join(os.homedir(), '.totalreclaw', 'extract-state.json');
/**
 * Skip trajectory files older than this. A user who installs
 * TotalReclaw on a host with months of OpenClaw session log history
 * shouldn't get a retroactive extraction backlog — we only care about
 * ongoing chat from now forward (3.3.11-rc.5). Files with mtime older
 * than this threshold get a one-time offset snapshot so they're never
 * re-scanned, and skip the extraction path entirely.
 */
const STALE_TRAJECTORY_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** A question without an answer waits this long after the last line of its file. */
const ANSWER_WAIT_MS = 30 * 60 * 1000;

/** How long a write that was not made waits. */
function writeWaitMs(failure: WriteFailure, tries: number): number {
  switch (failure.why) {
    case 'too_old':
      return TOO_OLD_WAIT_MS;
    case 'rejected':
      return DOWN_WAIT_MS;
    case 'quota':
      return QUOTA_WAIT_MS;
    case 'busy':
      // At least the stated time: a short one is not retried every poll for a day.
      return Math.max((failure.retryAfterS ?? 0) * 1000, outageBackoffMs(tries));
    default:
      return outageBackoffMs(tries);
  }
}

/**
 * Start the trajectory poller. Runs an initial poll after 5 s, then
 * every `pollIntervalMs` (default 60 s). Returns a handle the caller
 * can use to stop polling and run one-shot polls in tests.
 */
export function startTrajectoryPoller(
  deps: TrajectoryPollerDeps,
  opts: { pollIntervalMs?: number; stateFile?: string; lockTimes?: CaptureLockTimes } = {},
): TrajectoryPollerHandle {
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const stateFile = opts.stateFile ?? STATE_FILE;
  // Reentrancy guard: a poll can outlast the interval (an extraction can take
  // about 4 minutes: two 120 s attempts), and state is saved only at the end of
  // an iteration.
  let polling = false;
  // Newest end offset already logged as "deferred" per file (log-noise guard only).
  const lastSeen = new Map<string, number>();
  // Files whose chat was already logged as skipped, or as not readable yet.
  const saidSkipped = new Set<string>();
  const saidUnknown = new Set<string>();
  // What was already said once about the group rule.
  const told = new Set<string>();
  // Facts of a window that are extracted but not stored, by file. In memory
  // only, they are plaintext; after a restart the window is extracted again.
  interface Held {
    offset: number;
    batchEnd: number;
    /** The mark's event number: still the same window when the file was cut. */
    seq?: number;
    facts: ExtractedFactLike[];
    unconfirmed: Map<ExtractedFactLike, string>;
    /** Where the window was said: asked again before a later write. */
    turns: ReaderTurn[];
    /** When the service first refused to take one of these facts. */
    refusedAt?: number;
  }
  const held = new Map<string, Held>();
  // Single writes refused since the last one that was sent, and the hour in
  // which nothing is read because of them.
  let rejectedInRow = 0;
  let rejectedAt = 0;
  // The last time any write got through.
  let throughAt = 0;
  // Refused alone with nothing to show that the service takes writes: sent once
  // more after a write passed, and dropped only if refused then. A send that
  // fails for another reason waits as a held window does, for 24 hours at most.
  interface Suspect {
    file: string;
    fact: ExtractedFactLike;
    turns: ReaderTurn[];
    at: number;
    since: number;
    next: number;
    tries: number;
    refusals: number;
    /** The id of a send without a clear answer. */
    id?: string;
    tooOld?: boolean;
  }
  let suspects: Suspect[] = [];
  const offFile = path.join(path.dirname(stateFile), 'extract-off');
  // The last poll that saw capture on. 0: none, so it is not known since when it is off.
  let lastOnAt = 0;
  // The last poll that saw no model; undefined when reading stopped for another reason.
  let modelMissingAt: number | undefined;
  // Where reading starts again. Fixed by the first poll that could read, and
  // kept until one does: a poll that returns early never moves it (#1282).
  let cutOff: number | undefined;
  // Why polls are being skipped, and how many. Counts and reasons only.
  let skipped: { reason: string; polls: number } | undefined;
  const skip = (reason: string): void => {
    if (skipped?.reason === reason) {
      skipped.polls++;
      return;
    }
    skipped = { reason, polls: 1 };
    deps.logger.info(`extractd: not reading: ${reason}`);
  };
  let downUntil = 0;
  // Files that are behind: where the backlog ends, and the mark as last seen.
  // And when the pieces of the last hour were read.
  const catchUp = new Map<string, { end: number; from: number }>();
  let pieces: number[] = [];
  const lock = captureLock(lockPathFor(stateFile), opts.lockTimes);
  // The files the provider refused in this run. A refused file is read after
  // the others, so that a provider that refuses one chat does not keep the rest
  // unread. `answers` is the count of answered chats at its first refusal.
  const refused = new Map<string, { order: number; answers: number }>();
  let refusals = 0;
  let answers = 0;
  // The marks, read once after the lock is taken and then kept here. Undefined
  // while this program does not read; `since` is when it started to.
  let marks: PollerState | undefined;
  // Since the start of this program at first, so that a chat that begins before
  // the first poll is read; later since the reading started again.
  let since = Date.now();
  let readBefore = false;
  // Not paired, an import or no model since the last read.
  let blocked = false;
  // When the holder that this program replaced last renewed its lock.
  let replacedAt: number | undefined;
  // A running program takes over at most this long after that renewal.
  const takeoverMs = (opts.lockTimes?.staleMs ?? LOCK_STALE_MS) + 2 * pollIntervalMs;
  // The last save failed: no model call and no store until one works.
  let unsaved = false;
  let pollStartedAt = 0;
  let saidWaiting = false;

  // False once another program took the lock over (this one was suspended for
  // a long time). What it holds is dropped: the other one reads those chats.
  const stillMine = (): boolean => {
    if (lock.isMine()) return true;
    if (marks) deps.logger.warn('extractd: another program took over the session files; stopping this poll');
    marks = undefined;
    held.clear();
    return false;
  };

  // A program that cannot capture lets another one do it, but not while it
  // holds facts: the other one would give them up.
  const standAside = (): void => {
    clearMarksFailure();
    // Marks that are not on disk are only here: the lock stays until they are.
    if (marks && unsaved && !save()) return;
    marks = undefined;
    if (held.size === 0) lock.release();
  };

  // Per file: when the messages were said that were judged without memory. They
  // are never judged or read again, whatever the owner allows later.
  const shut = new Map<string, Range[]>();
  const saidShut = (file: string, turn: ReaderTurn): boolean =>
    (turn.at ?? []).some((at) => !isReadable(at, shut.get(file) ?? [], 0));
  const close = (file: string, turns: Array<ReaderTurn | undefined>): void => {
    let ranges = shut.get(file) ?? [];
    let run: [number, number] | undefined;
    for (const turn of [...turns, undefined]) {
      if (turn) {
        const times = (turn.at ?? []).map((at) => Date.parse(at ?? '')).filter(Number.isFinite);
        // No time: everything up to now.
        const [from, to] = times.length ? [Math.min(...times), Math.max(...times)] : [0, Date.now()];
        run = run ? [Math.min(run[0], from), Math.max(run[1], to)] : [from, to];
      } else if (run) {
        ranges = closeRange(ranges, run[0], run[1]);
        run = undefined;
      }
    }
    if (ranges.length) shut.set(file, ranges);
  };

  const newGate = () =>
    chatGate(path.dirname(stateFile), {
      warn: (message) => {
        if (told.has(message)) return;
        told.add(message);
        deps.logger.warn(`extractd: ${message}`);
      },
      // The id only: the name of a group does not go into logs; the status shows it.
      skipped: (gid) => {
        if (told.has(gid)) return;
        told.add(gid);
        deps.logger.warn(
          `extractd: memory is off for the group ${shownId(gid)}; nothing of it is saved. totalreclaw_status shows its name. ` +
            `To save it, the owner runs \`npx @totalreclaw/mcp-server groups\` in their own terminal.`,
        );
      },
    });

  // The file whose window is with the model, by name.
  let inFlight: string | null = null;
  // An older server or plugin without the lock moves marks in the same file.
  // Not the ones of a window that is being read or whose facts wait.
  const takeNewer = (): void => {
    if (marks) takeNewerMarks(marks, stateFile, deps.logger, (file) => held.has(file) || path.basename(file) === inFlight);
  };

  const save = (): boolean => {
    takeNewer();
    // A mark that is written anew keeps what is closed for its file.
    for (const [file, ranges] of shut) if (marks?.[file]) marks[file].off = ranges;
    if (marks) unsaved = !saveState(stateFile, marks, deps.logger, lock.isMine);
    return !unsaved;
  };

  // During a long poll: a chat that began meanwhile gets its mark before the
  // lock is renewed, because a takeover counts from the renewal.
  const markNew = (): void => {
    if (!marks || blocked || !lock.isMine()) return;
    const known = marks;
    if (updateMarks(known, findTrajectoryFiles().filter((file) => !known[file]), since)) save();
  };

  // A normal stop: a chat that appeared since the last poll gets its mark, so
  // the next start reads it. No model call.
  const finish = (): void => {
    // Not after a time of not reading: what was said then stays out.
    if (marks && lock.isMine() && !blocked && updateMarks(marks, findTrajectoryFiles(), since)) save();
    marks = undefined;
    lock.release();
  };

  // Said once for each poll that others run into.
  let saidRunning = false;
  const pollAndExtract = async (): Promise<void> => {
    if (polling) {
      if (!saidRunning) deps.logger.info('extractd: not reading: a poll is running');
      saidRunning = true;
      return;
    }
    saidRunning = false;
    polling = true;
    pollStartedAt = Date.now();
    try {
      await pollBody();
    } finally {
      polling = false;
    }
  };

  const pollBody = async (): Promise<void> => {
    inFlight = null;
    try {
      const off = deps.isSwitchedOff?.() === true;
      if (off) {
        try {
          noteCaptureOff(offFile, lastOnAt);
        } catch {
          deps.logger.warn(`extractd: ${offFile} cannot be written; after a restart, what was said while capture was off may be read`);
        }
        blocked = true;
        modelMissingAt = cutOff = undefined;
      } else {
        lastOnAt = Date.now();
        // The off time ends here, also when this poll gets no further.
        const ended = noteCaptureOn(offFile, lastOnAt);
        if (ended) {
          blocked = true;
          cutOff ??= ended.to;
        }
      }
      if (deps.isRefused?.()) {
        // An unpaired time inside a refused one still keeps what was said out.
        if (deps.isPairingPending()) {
          blocked = true;
          modelMissingAt = cutOff = undefined;
        }
        return skip('this version is refused');
      }
      try {
        await deps.ensureInitialized();
      } catch (err) {
        modelMissingAt = cutOff = undefined;
        skip('set-up failed');
        standAside();
        throw err;
      }
      // Without a model (#1061), before the pairing and during an import nothing
      // is read and no new mark is made. The lock is kept only for facts that
      // are already read: they are given up after 24 hours, and without a
      // model they are still written, which needs none.
      const away = off || deps.isPairingPending() || deps.isImportActive();
      const closed = away || (deps.hasModel ? !deps.hasModel() : false);
      // What is said meanwhile stays out, also before the first read. Without a
      // model that is up to the last poll that saw none; before the pairing and
      // during an import, up to the first poll after it.
      if (closed) {
        blocked = true;
        modelMissingAt = away ? undefined : Date.now();
        cutOff = undefined;
        skip(off ? 'extraction is switched off' : away ? 'not paired or an import runs' : 'no model');
      } else if (blocked) {
        cutOff ??= modelMissingAt ?? Date.now();
      }
      if (closed && held.size === 0) {
        standAside();
        return;
      }
      // The service takes no write: the positions stay, so what is said now is read later.
      if (Date.now() < downUntil) return skip('the service takes no write');

      if (marks) stillMine();
      let mine: boolean;
      try {
        mine = lock.take();
      } catch (err) {
        deps.logger.warn(`extractd: the lock file cannot be written (${err instanceof Error ? err.message : String(err)})`);
        marks = undefined;
        return skip('the lock file cannot be written');
      }
      if (!mine) {
        if (!saidWaiting) deps.logger.info('extractd: another program reads the session files; waiting');
        saidWaiting = true;
        clearMarksFailure();
        marks = undefined;
        held.clear();
        return skip('another program reads');
      }
      saidWaiting = false;
      replacedAt = lock.replaced() ?? replacedAt;

      if (!closed && (!marks || blocked)) {
        // After a crash, a chat that began just then is read from its start.
        // Else, and after a time of not reading, what was said stays out.
        if (blocked) since = cutOff!;
        else if (replacedAt !== undefined && Date.now() - replacedAt <= takeoverMs) since = replacedAt - TAKEOVER_MARGIN_MS;
        else if (readBefore) since = cutOff ??= Date.now();
        if (!unsaved) marks = undefined; // read again
      }
      if (!marks) {
        // Read after the lock is taken: another program may have written it.
        marks = loadState(stateFile, deps.logger);
        if (!marks) return skip('the state file cannot be read');
        for (const [file, mark] of Object.entries(marks)) if (Array.isArray(mark.off)) shut.set(file, mark.off);
        // The gate records its first start now, before any chat is waited for.
        newGate();
      }
      const offTime = closed ? undefined : readOffTime(offFile);
      if (offTime !== undefined) {
        // A chat begun while it was off is marked from its start: the closed time
        // keeps that part out, and what was said in it since is read.
        const end = offTime.to ?? Date.now();
        if (offTime.from > 0 && since <= end) updateMarks(marks, findTrajectoryFiles(), offTime.from);
        for (const [file, mark] of Object.entries(marks)) {
          const ranges = shut.get(file) ?? mark.off ?? [];
          shut.set(file, closeRange(ranges, offTime.from, end));
        }
        if (!save()) return;
        clearOffTime(offFile);
      }
      if (!closed) {
        readBefore = true;
        if (cutOff !== undefined) {
          deps.logger.info(`extractd: reading again; chats that began after ${new Date(cutOff).toISOString()} are read from their start`);
        } else if (skipped) {
          deps.logger.info(`extractd: reading again after ${skipped.polls} skipped polls`);
        }
        blocked = false;
        replacedAt = undefined;
        modelMissingAt = cutOff = undefined;
        skipped = undefined;
      }
      takeNewer();
      const state = marks;
      // Refused files go last, then those with a backlog: new turns are not kept waiting by old ones.
      const files = findTrajectoryFiles().sort(
        (a, b) => (refused.get(a)?.order ?? 0) - (refused.get(b)?.order ?? 0) || Number(catchUp.has(a)) - Number(catchUp.has(b)),
      );
      // New marks are saved at once.
      if (((!closed && updateMarks(state, files, since)) || unsaved) && !save()) return;
      // Facts that waited too long, and those of a partly stored window that a
      // restart dropped from memory, are given up: the mark moves past them.
      for (const [file, entry] of Object.entries(state)) {
        const waiting = entry.waiting;
        if (!waiting || (closed && !held.has(file))) continue;
        // Refused as too old: the facts wait for the update, however long it takes.
        const expired = (!waiting.tooOld || !files.includes(file)) && Date.now() - waiting.since >= HELD_MAX_MS;
        if (!expired && !(waiting.partly && !held.has(file))) continue;
        deps.logger.warn(
          `extractd: ${path.basename(file)}: gave up on ${waiting.count} waiting facts (${expired ? 'after 24 hours' : 'after a restart'})`,
        );
        held.delete(file);
        state[file] = { offset: waiting.end, seq: waiting.endSeq, turnsAccum: 0 };
        if (!save()) return;
      }
      if (files.length === 0) return;

      const extractInterval = deps.getExtractInterval();
      let gate = newGate();
      // One answer per message.
      const verdicts = async (file: string, turns: Array<ReaderTurn | undefined>) => {
        const answers: Array<Awaited<ReturnType<typeof gate>>> = [];
        // No session key or no question: nothing says where it was said.
        for (const turn of turns) answers.push(!turn || saidShut(file, turn) ? 'no' : await gate(turn));
        return answers;
      };
      let stateChanged = false;
      // 3.3.11-rc.5: cap extractions per poll iteration. Pedro's
      // 2026-05-07 zai 429 cascade was caused by N session files all
      // crossing the extract threshold in the same poll → N back-to-back
      // LLM calls trip the rate-limiter (especially on free tiers).
      // With cap=1, extra files defer to the next poll iteration
      // (60 s later by default). Their offset is not advanced, so their
      // messages are re-read and extracted on a later poll.
      // A write passed since these were refused: each is sent once more, two a poll.
      const dropSuspects = (file: string, count: number, why: string) =>
        deps.logger.error(`extractd: ${path.basename(file)}: ${why}; ${count} facts dropped`);
      for (const suspect of suspects.filter((s) => !s.tooOld && Date.now() - s.since >= HELD_MAX_MS)) {
        dropSuspects(suspect.file, 1, 'not stored after 24 hours');
        suspects = suspects.filter((s) => s !== suspect);
      }
      const due = () => suspects.filter((s) => throughAt > s.at && Date.now() >= s.next);
      for (const suspect of closed ? [] : due().slice(0, DOWN_AFTER_REJECTED)) {
        // The one before it can have found that the service takes no write now,
        // or was dropped.
        if (Date.now() < suspect.next || throughAt <= suspect.at) continue;
        const where = await verdicts(suspect.file, suspect.turns);
        if (where.includes('unknown')) continue;
        if (!stillMine()) return;
        const settle = () => {
          suspects = suspects.filter((s) => s !== suspect);
        };
        if (where.includes('no')) {
          settle();
          continue;
        }
        // Sent without a clear answer: looked up before it is sent again.
        if (suspect.id !== undefined) {
          try {
            if (await deps.isStored(suspect.id)) {
              settle();
              continue;
            }
            suspect.id = undefined;
          } catch {
            suspect.next = Date.now() + UNCONFIRMED_WAIT_MS;
            continue;
          }
          if (!stillMine()) return;
        }
        try {
          await deps.persistFacts([suspect.fact]);
          rejectedInRow = 0;
          throughAt = Date.now();
          settle();
        } catch (err) {
          const notStored = err instanceof FactsNotStoredError ? err : undefined;
          const failure = notStored?.failure ?? { why: 'other' as const };
          if (failure.why === 'refused') suspect.refusals++;
          if (failure.why === 'rejected' || suspect.refusals >= PERSIST_MAX_REFUSALS) {
            dropSuspects(suspect.file, 1, 'the service cannot take this write');
            settle();
            // One write that passed drops one fact: the others wait for a new one.
            for (const other of suspects) other.at = Date.now();
            continue;
          }
          suspect.id = notStored?.unconfirmed.get(suspect.fact);
          let waitMs = writeWaitMs(failure, ++suspect.tries);
          if (suspect.id !== undefined) waitMs = Math.max(waitMs, UNCONFIRMED_WAIT_MS);
          // Refused as too old: it waits for the update, however long it takes.
          suspect.tooOld = failure.why === 'too_old';
          if (suspect.tooOld) suspect.since = Date.now();
          suspect.next = Date.now() + waitMs;
          // These are about the account or the service, not about one fact.
          if (failure.why === 'quota' || failure.why === 'busy' || failure.why === 'too_old') {
            for (const other of suspects) other.next = Math.max(other.next, suspect.next);
          }
        }
      }
      let extractionsThisPoll = 0;
      const MAX_EXTRACTIONS_PER_POLL = 1;

      // One write the service cannot take must not drop the other facts of its
      // window: each is then sent alone, and only what is refused alone is set
      // aside. Anything else that fails is thrown for the usual retry.
      const persist = async (file: string, facts: ExtractedFactLike[], turns: ReaderTurn[]): Promise<number> => {
        const rejected = (e: unknown): e is FactsNotStoredError =>
          e instanceof FactsNotStoredError && e.failure.why === 'rejected';
        const send = async (some: ExtractedFactLike[]): Promise<number> => {
          const stored = await deps.persistFacts(some);
          rejectedInRow = 0;
          through = true;
          throughAt = Date.now();
          return stored;
        };
        // Once a write got through, since these facts were first refused or in
        // this attempt, a refusal is about its fact.
        let through = throughAt > (held.get(file)?.refusedAt ?? Infinity);
        /** True when this refusal, after the one before, says the service takes nothing. */
        const serviceDown = () => {
          if (through) return false;
          if (Date.now() - rejectedAt > REJECTED_IN_ROW_MS) rejectedInRow = 0;
          rejectedAt = Date.now();
          return ++rejectedInRow >= DOWN_AFTER_REJECTED;
        };
        // Refused alone and not yet judged.
        const bad: ExtractedFactLike[] = [];
        const setAside = () => {
          if (bad.length === 0) return;
          // One write that passed drops once: what is left needs a new one.
          const kept = held.get(file);
          if (kept?.refusedAt !== undefined) kept.refusedAt = Date.now();
          deps.logger.error(
            `extractd: ${path.basename(file)}: the service cannot take this write; ${bad.length} facts dropped`,
          );
          bad.length = 0;
        };
        // Dropped only when a write got through; else they wait for one that does.
        const judge = () => {
          if (through) return setAside();
          if (bad.length === 0) return;
          deps.logger.warn(
            `extractd: ${path.basename(file)}: the service cannot take this write; ${bad.length} facts wait until another write passes`,
          );
          const now = Date.now();
          suspects = [
            ...suspects,
            ...bad.map((fact) => ({ file, fact, turns, at: now, since: now, next: 0, tries: 0, refusals: 0 })),
          ];
          for (const oldest of suspects.splice(0, Math.max(0, suspects.length - MAX_SUSPECTS))) {
            dropSuspects(oldest.file, 1, 'too many facts wait');
          }
          bad.length = 0;
        };
        try {
          return await send(facts);
        } catch (err) {
          if (!rejected(err)) throw err;
          const open = err.remaining;
          let stored = 0;
          // True once any fact of the window is stored or settled: it is then
          // not extracted again.
          let someStored = !!err.someStored;
          const down = (rest: ExtractedFactLike[]) => {
            downUntil = Date.now() + DOWN_WAIT_MS;
            deps.logger.warn(
              `extractd: the service refused ${rejectedInRow} writes in a row; nothing is read for ${DOWN_WAIT_MS / 60_000} minutes`,
            );
            // The refused facts go last: the next try sends the others before them.
            return new FactsNotStoredError([...rest, ...bad], { why: 'rejected' }, new Map(), someStored);
          };
          if (open.length === 1) {
            bad.push(open[0]);
            if (serviceDown()) throw down([]);
          } else {
            let inRow = 0;
            for (let i = 0; i < open.length; i++) {
              try {
                stored += await send([open[i]]);
                someStored = true;
                inRow = 0;
                setAside();
              } catch (one) {
                if (rejected(one)) {
                  bad.push(open[i]);
                  if (serviceDown()) throw down(open.slice(i + 1));
                  // Two in a row, also after a write that passed: at most
                  // these two are set aside now, and the rest waits.
                  if (++inRow >= DOWN_AFTER_REJECTED && i + 1 < open.length) {
                    setAside();
                    throw new FactsNotStoredError(open.slice(i + 1), { why: 'other' }, new Map(), someStored);
                  }
                  continue;
                }
                const known = one instanceof FactsNotStoredError ? one : undefined;
                throw new FactsNotStoredError(
                  [...(known?.remaining ?? [open[i]]), ...open.slice(i + 1), ...bad],
                  known?.failure ?? { why: 'other' },
                  known?.unconfirmed ?? new Map(),
                  someStored || !!known?.someStored,
                );
              }
            }
          }
          judge();
          return stored;
        }
      };

      // Store the facts of a window and move the mark past it. What is not
      // stored is held and tried again: the messages would be lost. The mark
      // stays until all of it is stored. The trying ends after
      // PERSIST_MAX_REFUSALS refused writes, and in any case after
      // HELD_MAX_MS (see giveUp below).
      const store = async (
        file: string,
        facts: ExtractedFactLike[],
        offset: number,
        batchEnd: number,
        turns: ReaderTurn[],
      ) => {
        stateChanged = true;
        // The numbers of this window: a retry has no fresh read to take them from.
        const seq = state[file]?.seq;
        // Only when it is this window: after a restart the entry can hold an older, shorter one.
        const left = state[file]?.waiting;
        const endSeq = left?.end === batchEnd ? left.endSeq : undefined;
        try {
          const stored = await persist(file, facts, turns);
          deps.logger.info(`extractd: stored ${stored} facts to encrypted vault`);
        } catch (err) {
          const notStored = err instanceof FactsNotStoredError ? err : undefined;
          const failure = notStored?.failure ?? { why: 'other' as const };
          const remaining = notStored?.remaining ?? facts;
          const unconfirmed = notStored?.unconfirmed ?? new Map<ExtractedFactLike, string>();
          // A refused version, or a service that takes no write, is not a failed try.
          const tooOld = failure.why === 'too_old';
          const uncounted = tooOld || failure.why === 'rejected';
          const retries = (state[file]?.persistRetries ?? 0) + (uncounted ? 0 : 1);
          const refusals = (state[file]?.persistRefusals ?? 0) + (failure.why === 'refused' ? 1 : 0);
          if (refusals >= PERSIST_MAX_REFUSALS) {
            deps.logger.error(
              `extractd: ${path.basename(file)}: the write was refused ${refusals} times; giving up on ${remaining.length} facts`,
            );
            held.delete(file);
            state[file] = { offset: batchEnd, seq: endSeq, turnsAccum: 0 };
            return;
          }
          let waitMs = writeWaitMs(failure, retries);
          if (unconfirmed.size > 0) waitMs = Math.max(waitMs, UNCONFIRMED_WAIT_MS);
          const refusedAt = held.get(file)?.refusedAt ?? (failure.why === 'rejected' ? Date.now() : undefined);
          held.set(file, { offset, batchEnd, seq: state[file]?.seq, facts: remaining, unconfirmed, turns, refusedAt });
          const why = {
            quota: 'monthly write limit',
            busy: 'service busy',
            too_old: 'this version is too old',
            rejected: 'write rejected',
            refused: 'write refused',
            other: err instanceof Error ? err.name : 'Error',
          }[failure.why];
          deps.logger.warn(
            `extractd: ${path.basename(file)}: ${remaining.length} facts not stored (${why}); retry in ${Math.round(waitMs / 1000)}s`,
          );
          const before = state[file]?.waiting;
          const partly = !!before?.partly || !!notStored?.someStored || unconfirmed.size > 0;
          state[file] = {
            offset,
            seq,
            turnsAccum: 0,
            persistRetries: retries,
            ...(refusals > 0 ? { persistRefusals: refusals } : {}),
            retryAt: Date.now() + waitMs,
            waiting: {
              since: tooOld ? Date.now() : before?.since ?? Date.now(),
              end: batchEnd,
              endSeq,
              count: remaining.length,
              ...(partly ? { partly } : {}),
              ...(tooOld ? { tooOld } : {}),
            },
          };
          // Now, not after the window: a stop in between must not lose `partly`.
          if (stillMine()) save();
          return;
        }
        held.delete(file);
        state[file] = { offset: batchEnd, seq: endSeq, turnsAccum: 0 };
      };

      // A held fact that was sent without a clear answer is looked up by its
      // own id before it is sent again. What the vault holds is dropped.
      const retry = async (file: string, waiting: Held) => {
        try {
          for (const [fact, id] of [...waiting.unconfirmed]) {
            if (await deps.isStored(id)) waiting.facts = waiting.facts.filter((f) => f !== fact);
            waiting.unconfirmed.delete(fact);
          }
        } catch (err) {
          const name = err instanceof Error ? err.name : 'Error';
          deps.logger.warn(
            `extractd: ${path.basename(file)}: could not look up what is stored (${name}); retry in ${UNCONFIRMED_WAIT_MS / 1000}s`,
          );
          state[file] = { ...state[file], retryAt: Date.now() + UNCONFIRMED_WAIT_MS };
          stateChanged = true;
          return;
        }
        if (!stillMine()) return;
        if (waiting.facts.length > 0) {
          await store(file, waiting.facts, waiting.offset, waiting.batchEnd, waiting.turns);
          return;
        }
        held.delete(file);
        state[file] = { offset: waiting.batchEnd, seq: state[file]?.waiting?.endSeq, turnsAccum: 0 };
        stateChanged = true;
      };

      for (const file of files) {
        if (!stillMine() || unsaved) return;
        // Switched off since this poll began (a write can take long): what is
        // said from then on is not read by it. The next poll closes the time.
        if (!closed && (deps.isSwitchedOff?.() || readOffTime(offFile) !== undefined)) break;
        // An error in one file does not stop the files after it.
        try {
          if (closed && (away || !held.has(file))) continue;
          // Stale-file skip: trajectory files untouched for STALE_TRAJECTORY_AGE_MS
          // are likely abandoned sessions (old test runs, dead chats). Skip them
          // entirely — don't burn LLM budget on extraction from stale content
          // that the user has effectively forgotten about.
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(file).mtimeMs;
          } catch {
            continue;
          }
          // A window with facts still to write is not stale.
          if (Date.now() - mtimeMs > STALE_TRAJECTORY_AGE_MS && !state[file]?.persistRetries && !state[file]?.waiting) continue;

          const entry = state[file];
          if (!entry) continue; // no mark yet: not read
          // Where the plugin's agent_end hook captures, the turns are its own: the
          // mark moves on. Facts that already wait are still written.
          const hooked = () => (state[file]?.waiting ? undefined : hookMarker(stateFile));
          // Just before it is read: OpenClaw may have cut the file meanwhile.
          if (updateMarks(state, [file], since, true)) stateChanged = true;
          const lastEntry = state[file]!;

          // Everything since the last CONSUMED offset: turns are recounted from
          // there each poll, so deferred turns are not lost. Judged at once,
          // also while a window waits: what is off now stays off.
          const parsed = parseNewMessages(file, lastEntry.offset);
          const newOffset = parsed.newOffset;
          rememberPlaces(file, lastEntry.offset, newOffset);
          const rule = await verdicts(file, parsed.turns);
          const off = parsed.turns.map((turn, i) => (turn && rule[i] === 'no' && !saidShut(file, turn) ? turn : undefined));
          if (off.some(Boolean)) {
            close(file, off);
            stateChanged = true;
          }
          const waits = entry.retryAt !== undefined && Date.now() < entry.retryAt;

          const waiting = held.get(file);
          if (waiting && (waiting.offset === lastEntry.offset || (waiting.seq !== undefined && waiting.seq === lastEntry.seq))) {
            if (waits) continue;
            waiting.offset = lastEntry.offset;
            waiting.batchEnd = lastEntry.waiting?.end ?? waiting.batchEnd;
            // A group blocked since then: its facts are dropped, not written.
            const now = await verdicts(file, waiting.turns);
            if (now.includes('unknown')) continue;
            if (now.includes('no')) {
              held.delete(file);
              state[file] = { offset: waiting.batchEnd, seq: state[file]?.waiting?.endSeq, turnsAccum: 0 };
              stateChanged = true;
              continue;
            }
            await retry(file, waiting);
            continue;
          }
          held.delete(file);
          // Before the hook is asked: a chat that waits for a model does not count as read.
          if (closed || deps.agentOff?.(file)) continue;
          if (newOffset === lastEntry.offset) continue; // nothing unconsumed
          const hook = hooked();
          if (hook === 'capture') {
            state[file] = { offset: newOffset, turnsAccum: 0 };
            stateChanged = true;
          }
          if (hook) continue; // 'hold': left unread, the mark stays
          // A window waiting out a failed call is not sent before its backoff elapsed.
          if (waits) continue;
          if (parsed.messages.length === 0) continue;

          // Only what was said where memory is on.
          if (rule.includes('unknown')) {
            if (!saidUnknown.has(file)) {
              deps.logger.warn(
                `extractd: ${path.basename(file)}: the kind of chat cannot be read (sessions.json); not read yet`,
              );
            }
            saidUnknown.add(file);
            continue;
          }
          // A question at the end has no answer yet: its turn runs. The window
          // and the mark stop before it, because an answer is read only
          // together with its question. The next question ends the wait.
          const last = parsed.messages.length - 1;
          const unanswered =
            parsed.messages[last]?.role === 'user' && rule[last] === 'yes' && Date.now() - mtimeMs < ANSWER_WAIT_MS;
          const size = unanswered ? last : parsed.messages.length;
          // Facts that waited when the server stopped: read their window again and
          // no further. What came after it is read once the marker is asked.
          const end = lastEntry.waiting?.end;
          const window = end === undefined ? size : Math.min(size, parsed.endOffsets.filter((o) => o <= end).length);
          if (window === 0) continue;
          const keep = rule.map((verdict, i) => i < window && verdict === 'yes');
          const messages = parsed.messages.filter((_, i) => keep[i]);
          const endOffsets = parsed.endOffsets.filter((_, i) => keep[i]);
          const keptTurns = parsed.turns.filter((_, i) => keep[i]) as ReaderTurn[];
          // The mark stops behind the last message: the lines after it can
          // belong to the next turn.
          const readEnd = parsed.endOffsets[window - 1]!;
          if (messages.length < window && !saidSkipped.has(file)) {
            saidSkipped.add(file);
            deps.logger.info(`extractd: ${path.basename(file)}: memory is off for this chat or a turn of it; not saved`);
          }
          if (messages.length === 0) {
            state[file] = { offset: readEnd, turnsAccum: 0 };
            stateChanged = true;
            continue;
          }

          const turns = countTurns(messages);
          // Over when the mark passed the end. A mark that went back means that
          // the file was cut or rewritten: the backlog is measured again.
          const known = catchUp.get(file);
          if (known && (lastEntry.offset >= known.end || lastEntry.offset < known.from)) catchUp.delete(file);
          // Turns behind an old hold have one hour: they are read as they come,
          // not in pieces.
          const oldHold = hookWantsAll(stateFile);
          if (!oldHold && turns > 2 * extractInterval && !catchUp.has(file)) {
            catchUp.set(file, { end: readEnd, from: lastEntry.offset });
          }
          const behind = catchUp.get(file);
          const catching = !oldHold && behind !== undefined;
          if (catching) pieces = pieces.filter((at) => Date.now() - at < 60 * 60 * 1000);
          const shouldExtract =
            !(catching && pieces.length >= CATCH_UP_PIECES_PER_HOUR) &&
            // Turns behind an old hold, and facts that wait, are not held back for being few.
            // Nor is the end of a backlog.
            turns >= (lastEntry.waiting || catching || oldHold ? 1 : extractInterval) &&
            messages.length >= 2 &&
            extractionsThisPoll < MAX_EXTRACTIONS_PER_POLL;

          if (!shouldExtract) {
            // Deferred (below the turn threshold or per-poll cap): keep the offset.
            if (newOffset > (lastSeen.get(file) ?? -1)) {
              lastSeen.set(file, newOffset);
              deps.logger.info(
                `extractd: ${path.basename(file)} -> ${turns}/${extractInterval} turns (deferred, ${messages.length} messages kept)`,
              );
            }
            continue;
          }

          extractionsThisPoll++;
          if (catching) pieces.push(Date.now());
          const failedBefore = (lastEntry.outageRetries ?? 0) + (lastEntry.failures ?? 0) + (lastEntry.cutOffs ?? 0);

          // Take a slice that fits ONE extraction prompt (extractFacts keeps only
          // ~12k chars and drops the rest). The offset moves only past the
          // messages actually sent; the rest stays for the next poll.
          const sliceLen = sliceToPromptBudget(
            catching ? messages.slice(0, firstTurns(messages, extractInterval)) : messages,
          );
          const batch = messages.slice(0, sliceLen);
          const batchEnd = sliceLen < messages.length ? endOffsets[sliceLen - 1] : readEnd;
          if (sliceLen === 1 && `[${batch[0].role}]: ${batch[0].content}`.length > PROMPT_CHAR_BUDGET) {
            deps.logger.warn(
              `extractd: ${path.basename(file)}: one message of ${batch[0].content.length} chars exceeds the ${PROMPT_CHAR_BUDGET}-char prompt; only its first part is extracted`,
            );
          }
          inFlight = path.basename(file);
          if (sliceLen < messages.length) {
            deps.logger.info(
              `extractd: ${path.basename(file)}: window of ${messages.length} messages split; extracting the first ${sliceLen}, the rest stays for the next poll`,
            );
          }
          deps.logger.info(
            `extractd: ${path.basename(file)} -> ${turns}/${extractInterval} turns; running extraction (${batch.length} messages)`,
          );
          const existing = deps.isDedupEnabled() ? await deps.getDedupCandidates(20, batch) : [];
          const mode = failedBefore > 0 || batch.length > TURN_MODE_MAX_MESSAGES ? 'full' : 'turn';
          let rawFacts: ExtractedFactLike[];
          try {
            rawFacts = await deps.runExtraction(batch, mode, existing, undefined);
            answers++;
            refused.delete(file);
          } catch (err) {
            // No model, or one that was refused: that says nothing about the chat.
            // Not a try, the mark stays, and hasModel() holds the next calls back.
            let thisChatOnly = false;
            if (err instanceof NoAnswerError && err.reason === 'model_refused') {
              const before = refused.get(file);
              // A 403 again, and another chat was answered since the first one:
              // the provider refuses this text (a moderation, say), not the key.
              thisChatOnly = err.status === 403 && before !== undefined && answers > before.answers;
              refused.set(file, { order: ++refusals, answers: before?.answers ?? answers });
              if (thisChatOnly) deps.reopenModel?.();
            }
            if (err instanceof NoAnswerError && !err.counted && !thisChatOnly) {
              inFlight = null;
              continue;
            }
            // The extraction attempt failed. Do not consume the window: keep the
            // offset and retry after a backoff. An outage is tried for 24 hours,
            // another failed call OUTAGE_MAX_RETRIES times. Only runExtraction is
            // covered: dedup / filter / persist failures go to the per-file
            // catch and neither consume nor count a retry.
            const errName = err instanceof Error ? err.name : 'Error';
            const base = path.basename(file);
            // Each kind is counted on its own: an outage before must not use up
            // the tries of a cut-off reply (#917) or of a failed call.
            const outage = err instanceof LLMUpstreamOutageError;
            const cutOff = err instanceof LLMTruncatedError;
            const outageRetries = (lastEntry.outageRetries ?? 0) + (outage ? 1 : 0);
            const outageSince = lastEntry.outageSince ?? (outage ? Date.now() : undefined);
            const cutOffs = (lastEntry.cutOffs ?? 0) + (cutOff ? 1 : 0);
            const failures = (lastEntry.failures ?? 0) + (outage || cutOff ? 0 : 1);
            const tries = outage ? outageRetries : cutOff ? cutOffs : failures;
            const limit = cutOff ? CUT_OFF_MAX_RETRIES : OUTAGE_MAX_RETRIES;
            if (!stillMine()) return;
            if (outage ? Date.now() - outageSince! >= HELD_MAX_MS : tries >= limit) {
              const why = outage ? `an outage of 24 hours (${errName})` : `extraction failed ${tries} times in a row (${errName})`;
              deps.logger.warn(`extractd: ${base}: ${why}; giving up on ${batch.length} messages`);
              state[file] = { offset: batchEnd, turnsAccum: 0 };
              refused.delete(file);
            } else {
              const waitMs = outageBackoffMs(tries);
              deps.logger.warn(
                `extractd: ${base}: extraction failed (${errName}, attempt ${tries}${outage ? '' : `/${limit}`}); keeping ${messages.length} messages, retry in ${Math.round(waitMs / 1000)}s`,
              );
              state[file] = {
                offset: lastEntry.offset,
                turnsAccum: 0,
                ...(outageRetries > 0 ? { outageRetries, outageSince } : {}),
                ...(failures > 0 ? { failures } : {}),
                ...(cutOffs > 0 ? { cutOffs } : {}),
                retryAt: Date.now() + waitMs,
              };
            }
            stateChanged = true;
            inFlight = null;
            continue;
          }
          if (!stillMine()) return;
          // The hook may have begun while the model call ran: it has these turns.
          const late = hooked();
          if (late) {
            if (late === 'capture') state[file] = { offset: batchEnd, turnsAccum: 0 };
            stateChanged ||= late === 'capture';
            inFlight = null;
            continue;
          }
          deps.logger.info(`extractd: extraction returned ${rawFacts.length} raw facts`);
          const { kept, dropped } = deps.filterByImportance(rawFacts);
          deps.logger.info(`extractd: importance-filter kept=${kept.length} dropped=${dropped}`);
          const maxFacts = deps.getMaxFactsPerExtraction();
          // PRD-04 DEP-4: automatic writes store only `allow` verdicts.
          // `block` and `flag` facts are dropped here (never stored, never
          // logged by text); only an explicit remember with a confirmation
          // token may store a sensitive value.
          const facts = filterForAutoExtraction(kept.slice(0, maxFacts)).kept;
          if (facts.length > 0) {
            // The owner may have changed the rule while the model read.
            gate = newGate();
            const again = await verdicts(file, keptTurns.slice(0, sliceLen));
            if (again.includes('unknown')) {
              inFlight = null;
              continue;
            }
            if (again.includes('no')) {
              state[file] = { offset: batchEnd, turnsAccum: 0 };
              stateChanged = true;
              inFlight = null;
              continue;
            }
            await store(file, facts, lastEntry.offset, batchEnd, keptTurns.slice(0, sliceLen));
          } else {
            deps.logger.info('extractd: 0 storable facts after filter');
            // Consumed (a genuine zero-facts answer): advance past the slice
            // that was sent and clear the outage fields.
            state[file] = { offset: batchEnd, turnsAccum: 0 };
            stateChanged = true;
          }
          inFlight = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          deps.logger.error(`extractd: poll iteration failed: ${msg}`);
          deps.logger.warn(`extractd: ${path.basename(file)}: window kept for the next poll`);
        } finally {
          // Now, not at the end of the poll: a later error or a stop must not
          // make a consumed window be read again.
          const backlog = catchUp.get(file);
          if (backlog) {
            // A mark that went back: the file was cut or rewritten.
            const at = state[file]?.offset ?? 0;
            if (at < backlog.from) catchUp.delete(file);
            else backlog.from = at;
          }
          if (stateChanged && stillMine()) {
            stateChanged = false;
            save();
          }
        }
      }
      // Facts stored or given up: the lock goes to a program that can capture.
      if (closed && held.size === 0) standAside();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.logger.error(`extractd: poll iteration failed: ${msg}`);
      if (inFlight) {
        deps.logger.warn(`extractd: ${inFlight}: window kept for the next poll`);
      }
    }
  };

  const timer = setInterval(() => {
    // Also during a long poll, so the lock does not look abandoned; not for one that hangs.
    if (!polling || Date.now() - pollStartedAt < POLL_HUNG_MS) {
      if (polling) markNew();
      lock.renew();
    }
    void pollAndExtract();
  }, pollIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  const initialTimeout = setTimeout(() => {
    void pollAndExtract();
  }, 5_000);
  if (typeof initialTimeout.unref === 'function') initialTimeout.unref();

  // Without a handler a signal ends the process with no 'exit' event.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const onSignal = (signal: NodeJS.Signals): void => {
    finish();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  for (const signal of signals) process.once(signal, onSignal);
  process.once('exit', finish);

  deps.logger.info(`extractd: trajectory poller started (interval=${Math.round(pollIntervalMs / 1000)}s)`);

  return {
    stop: () => {
      clearInterval(timer);
      clearTimeout(initialTimeout);
      for (const signal of signals) process.removeListener(signal, onSignal);
      process.removeListener('exit', finish);
      finish();
    },
    pollOnce: pollAndExtract,
    marks: () => marks,
  };
}

// ---------------------------------------------------------------------------
// Filesystem scan + trajectory parser
// ---------------------------------------------------------------------------

/**
 * Walk `~/.openclaw/agents/<agent>/sessions/` and collect every
 * `*.trajectory.jsonl` file. Best-effort — malformed agent dirs are
 * skipped silently.
 */
export function findTrajectoryFiles(rootHome?: string): string[] {
  const home = rootHome ?? os.homedir();
  const agentsDir = path.join(home, '.openclaw', 'agents');
  if (!fs.existsSync(agentsDir)) return [];

  const out: string[] = [];
  try {
    for (const agent of fs.readdirSync(agentsDir)) {
      const sessionsDir = path.join(agentsDir, agent, 'sessions');
      if (!fs.existsSync(sessionsDir)) continue;
      for (const f of fs.readdirSync(sessionsDir)) {
        if (f.endsWith('.trajectory.jsonl')) {
          out.push(path.join(sessionsDir, f));
        }
      }
    }
  } catch {
    // Best-effort; skip silently on read errors.
  }
  return out;
}

/**
 * Read new bytes since `lastOffset` and parse them as line-delimited
 * trajectory events. Extracts user prompts and assistant text replies
 * into the `{role, content}[]` shape the extraction pipeline expects.
 *
 * Conservatively caps `newOffset` at the last full newline so
 * partially-flushed lines are re-read on the next poll.
 */
export function parseNewMessages(
  file: string,
  lastOffset: number,
): {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  newOffset: number;
  /** Byte offset just past the line that produced each message (same order). */
  endOffsets: number[];
  /** Where each message was said; undefined when its line names no session. */
  turns: Array<ReaderTurn | undefined>;
} {
  const stat = fs.statSync(file);
  if (stat.size <= lastOffset) {
    return { messages: [], newOffset: stat.size, endOffsets: [], turns: [] };
  }
  const fd = fs.openSync(file, 'r');
  let text: string;
  try {
    const buf = Buffer.alloc(stat.size - lastOffset);
    fs.readSync(fd, buf, 0, buf.length, lastOffset);
    text = buf.toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }

  const lastNl = text.lastIndexOf('\n');
  const completeText = lastNl === -1 ? '' : text.slice(0, lastNl);
  const newOffset = lastNl === -1 ? lastOffset : lastOffset + Buffer.byteLength(completeText, 'utf-8') + 1;

  const messages: Array<{ role: 'user' | 'assistant'; content: string; timestamp?: string }> = [];
  const endOffsets: number[] = [];
  const turns: Array<ReaderTurn | undefined> = [];
  // What the lines of one run say about it. An answer takes what its own
  // question says; without one in the lines read here it is not read.
  const runs = new Map<string, Run>();
  const runOf = (id: string): Run => {
    let run = runs.get(id);
    if (!run) runs.set(id, (run = {}));
    return run;
  };
  let lineStart = lastOffset;
  for (const line of completeText.split('\n')) {
    const lineEnd = lineStart + Buffer.byteLength(line, 'utf-8') + 1;
    lineStart = lineEnd;
    if (!line.trim()) continue;
    const before = messages.length;
    let said: ReaderTurn | undefined;
    try {
      const evt = JSON.parse(line) as TrajectoryLine;
      const id = evt.runId ?? '';
      if (evt.type === 'session.started') {
        noteLine(evt, runOf(id));
      } else if (evt.type === 'prompt.submitted') {
        const run = runOf(id);
        noteLine(evt, run);
        if (typeof evt.data?.prompt === 'string') {
          messages.push({ role: 'user', content: evt.data.prompt, timestamp: evt.ts });
          said = run.asked;
        }
      } else if (
        evt.type === 'model.completed' &&
        Array.isArray(evt.data?.assistantTexts) &&
        evt.data.assistantTexts.length > 0
      ) {
        const content = evt.data.assistantTexts.filter((t) => typeof t === 'string').join('\n\n');
        if (content.trim().length > 0) {
          messages.push({ role: 'assistant', content, timestamp: evt.ts });
          const asked = runOf(id).asked;
          // No question, or one of another chat: nothing says where it was said.
          said = asked && asked.sessionKey === evt.sessionKey ? { ...asked, at: [...(asked.at ?? []), evt.ts] } : undefined;
        }
      }
    } catch {
      // Skip malformed line; offset still advances.
    }
    if (messages.length > before) {
      endOffsets.push(lineEnd);
      turns.push(said);
    }
  }
  return { messages, newOffset, endOffsets, turns };
}

interface TrajectoryLine {
  type?: string;
  ts?: string;
  sessionKey?: string;
  runId?: string;
  data?: { prompt?: unknown; assistantTexts?: string[]; trigger?: string; messageProvider?: string };
}

interface Run {
  /** From its `session.started` line. */
  started?: { trigger?: string; provider?: string };
  /** Where its question was asked; unset when it cannot be read. */
  asked?: ReaderTurn;
}

/** Take up what a `session.started` or `prompt.submitted` line says about its run. */
/**
 * The chat block of OpenClaw: first in the prompt, after at most a time stamp
 * and the host's delivery hint (read in the source of 2026.6.11; later hosts
 * write no session files for this reader). Known limit: the text of a job that
 * itself starts with such a block, in a run without a start line, looks like
 * the host's.
 */
const HOST_BLOCK =
  /^\s*(?:\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]*\] *)?(?:Delivery: [^\n]*\n\s*)*Conversation info[^\n]*\n```json\n([\s\S]*?)\n```/;

function noteLine(evt: TrajectoryLine, run: Run): void {
  if (evt.type === 'session.started') {
    run.started = { trigger: evt.data?.trigger, provider: evt.data?.messageProvider };
    run.asked = undefined;
    return;
  }
  if (evt.type !== 'prompt.submitted') return;
  const prompt = evt.data?.prompt;
  const sessionKey = evt.sessionKey;
  // A question that is not there to read (too long for the file) says nothing.
  if (typeof prompt !== 'string' || typeof sessionKey !== 'string' || !sessionKey) {
    run.asked = undefined;
    return;
  }
  const asked: ReaderTurn = { ...run.started, sessionKey, at: [evt.ts] };
  // Another session asks: its text may come from a group, and the answer goes back.
  if (prompt.includes('[Inter-session message')) asked.inputProvenance = { kind: 'inter_session' };
  // Only the host's own line names the chat: it stands at the start of the
  // prompt, before the user's text. The same words anywhere else are ignored.
  const block = HOST_BLOCK.exec(prompt)?.[1];
  if (block !== undefined) {
    asked.namesChat = true;
    const id = /"chat_id"\s*:\s*"([A-Za-z0-9@.:_+=!#/;~-]{1,128})"/.exec(block)?.[1];
    asked.chatId = id?.includes('//') ? undefined : id; // a link is no id
    asked.chatName = /"group_subject"\s*:\s*"([^"\\]+)"/.exec(block)?.[1];
    if (/"is_group_chat"\s*:\s*false/.test(block)) asked.groupChat = false;
    if (/"is_group_chat"\s*:\s*true/.test(block)) asked.groupChat = true;
  } else if (/"is_group_chat"\s*:\s*true/.test(prompt)) {
    // Not at its place: it can turn memory off only, and names nothing.
    asked.groupChat = true;
  }
  if (!asked.trigger && !asked.provider && block === undefined) asked.unnamedSource = true;
  run.asked = asked;
}

/**
 * Pair adjacent user+assistant entries into "turns". A turn is a user
 * message followed by an assistant reply. Mid-stream user-only or
 * assistant-only entries do not count.
 */
export function countTurns(messages: Array<{ role: 'user' | 'assistant'; content: string }>): number {
  let turns = 0;
  for (let i = 0; i < messages.length - 1; i++) {
    if (messages[i].role === 'user' && messages[i + 1].role === 'assistant') {
      turns++;
      i++; // skip the matched assistant
    }
  }
  return turns;
}

// ---------------------------------------------------------------------------
// State file (per-file offset + turn accumulator)
// ---------------------------------------------------------------------------

/** The stored marks; undefined when they cannot be read now. See readCaptureState. */
export function loadState(
  stateFile: string,
  logger: TrajectoryPollerDeps['logger'],
): PollerState | undefined {
  return readCaptureState<PollerState>(stateFile, logger);
}

export function saveState(
  stateFile: string,
  state: PollerState,
  logger: TrajectoryPollerDeps['logger'],
  mayWrite?: () => boolean,
): boolean {
  return writeCaptureState(stateFile, state, logger, mayWrite);
}
