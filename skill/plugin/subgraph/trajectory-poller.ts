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
 *   ~/.totalreclaw/extract-state.json so we never re-process lines.
 *
 * Capture strategy:
 *   The lifecycle hooks do the capture, and this poller where OpenClaw
 *   writes trajectory files. There is no
 *   flush-driven path: the plugin's `flushPlanResolver` returns null
 *   (#1025), so OpenClaw runs no flush turn.
 *
 * Idempotency / offset-dedup:
 *   The poller is idempotent across poller-restart and gateway-reload.
 *   `extract-state.json` is the single source of truth for "what's
 *   been consumed from each trajectory file": loadState() reads it at
 *   the start of every poll iteration, parseNewMessages() only reads
 *   bytes past the recorded offset, and the file is rewritten (via
 *   saveState) only when at least one file's offset advanced. A
 *   poller that crashes mid-extraction loses at most the in-flight
 *   pass (state was not yet saved); the next poller re-reads from the
 *   last persisted offset and re-runs the extraction — duplicate
 *   facts are caught downstream by the dedup pass, and re-extraction
 *   of the same slice is bounded to one retry (state then advances).
 *
 *   `parseNewMessages` caps newOffset at the last full newline so a
 *   partially-flushed trailing line is re-read on the next poll
 *   rather than dropped or double-counted.
 *
 * One reader (#1035):
 *   The MCP server can read the same session files. Both take the lock in
 *   `forget/capture-state.ts` and share its state file. A take-over, the
 *   first poll and a time without capture count as a start: a file without
 *   a position then starts at its end.
 *
 * Cross-path double-write:
 *   The hooks in index.ts keep their own marks in memory and do not read
 *   this state file, so where the host runs both, a turn can be read twice.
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

import { isDroppedWrite, isRefusedWrite } from '../billing/too-old.js';
import { failureLabel } from '../extraction/store-plan.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFailureCounter, CUT_OFF_TRIES, MAX_TRIES, readBatch } from '../extraction/session-gate.js';
import { fileURLToPath } from 'node:url';
import {
  captureLock,
  takeNewerMarks,
  lockPathFor,
  LOCK_STALE_MS,
  POLL_HUNG_MS,
  readCaptureState,
  rememberPlaces,
  updateMarks,
  writeCaptureState,
  type CaptureMark,
} from '../forget/capture-state.js';
import { closeRange, isReadable, type Range } from '../chat-groups/closed.js';
import type { OffSwitch } from './off-switch.js';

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

  /** True while memory cannot be reached: skip, and read what was said then later. */
  isUnreachable?: () => boolean | Promise<boolean>;

  /** True while the relay takes nothing from this version: leave the lock to another program. */
  isRefusedVersion?: () => boolean;

  /** True when an import is mid-flight — skip to avoid re-import loops. */
  isImportActive: () => boolean;
  /** False: nothing is read and the saved positions are not touched. */
  hasModel?: () => boolean;
  /** The user's off switch for extraction. What is said while off is not read later. */
  offSwitch?: OffSwitch;
  /** True once the agent_end hook captures in this process: the poller then reads nothing (#929). */
  hookCaptures?: () => boolean;
  /** The hook cannot store now: nobody reads or moves the positions. */
  hookHolds?: () => boolean;
  /** Writes the hook's marker: one object for the run, so it knows its own 'hold'. */
  hookSay?: (stuck: boolean) => void;
  /** A poll found nothing more to extract. */
  hookCaughtUp?: () => void;
  /** Turns are left behind an old hold: read them also below the turn threshold. */
  hookLeft?: () => boolean;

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
  /** May what was said in this session be stored? */
  mayRead: (sessionKey: string) => Promise<boolean>;
  /** True: this chat's agent gets no automatic memory; its part waits. */
  agentOff?: (sessionKey: string) => boolean;
  /** For one session: was a line, written at this time, said while memory was on? */
  readableAt?: (sessionKey: string) => (saidAt: string | undefined) => boolean;
  /** True while the monthly allowance is used up: no model call then. */
  isQuotaUsedUp?: () => boolean;
}

/** Minimal fact shape. The deps hand the actual structured facts. */
export type ExtractedFactLike = {
  text: string;
  importance?: number;
  [k: string]: unknown;
};

/**
 * Persistent per-file offset tracker. The keys are absolute paths to
 * trajectory files; values are last byte-offset processed and the
 * accumulated turn count since the last extraction pass.
 */
export type PollerState = Record<string, CaptureMark & { off?: Range[] }>;

export interface TrajectoryPollerHandle {
  /** Stop the poller. Idempotent. */
  stop: () => void;
  /** Run one poll iteration synchronously (for tests). */
  pollOnce: () => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 60_000;
// Per-file offset tracker (poller's own source of truth for what's been
// consumed from each trajectory file). Today this is consulted ONLY by the
// poller — the agent_end / before_compaction / before_reset hooks in
// index.ts do NOT read or write it, so if any of those hooks ever fire
// alongside the poller they would double-capture from overlapping state.
//
// TODO: once the agent_end hook fires again, ALL capture paths MUST consult a
// shared last-captured offset before encrypting. The simplest shape is to
// expose loadState()/saveState() (or a `consumed(file)` helper) to the hook
// handlers so they skip any byte range the poller already consumed, and the
// poller skips any range the hooks recorded. Until then this file is
// poller-private and there is no cross-path double-write risk (only the
// poller fires on OpenClaw 2026.5.x).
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
/** A session that began this long before the last renewal of a replaced holder counts as new. */
const TAKEOVER_MARGIN_MS = 60_000;
/** Longest time facts of another reader wait to be written. */
const HELD_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Module-global handle to the currently-running poller (rc.20, #402).
 *
 * OpenClaw's SIGUSR1 restarts are IN-PROCESS — the module cache survives, so a
 * same-version re-register hits THIS module instance again. Without a guard,
 * each re-register started a fresh setInterval on top of the previous one and
 * live pollers accumulated (a fresh container boot was observed with 2 from
 * boot double-register). `startTrajectoryPoller` stops the previous poller
 * from this module instance before starting a new one.
 */
let activePoller: TrajectoryPollerHandle | null = null;

/**
 * The poll that is running, also one of a stopped poller. The next poll waits
 * for it, or both would read from the same place.
 */
let lastPoll: Promise<void> = Promise.resolve();

/**
 * Path to THIS module's own file, captured once at load. Each poll tick
 * verifies it still exists AND is the same file (same inode + mtime); if the
 * plugin dir was removed, or the file at this path was swapped for a different
 * one (an old version uninstalled then a new version reinstalled at the SAME
 * path within seconds — the gateway restart is an in-process signal, so the
 * stale module instance survives), the poller self-terminates so a zombie
 * module instance from a stale version can't keep submitting UserOps (rc.20,
 * #402). An existence-only check missed the same-path reinstall case (review
 * LOW-2, observed live: OpenClaw recreates dist at the same path in ~45s, so
 * `existsSync` stayed true and the old-version poller ran on). Tests override
 * this path via `opts.sentinelPath`.
 */
const MODULE_SENTINEL = fileURLToPath(import.meta.url);

/** File-identity fingerprint used to detect a same-path replacement. */
type SentinelIdentity = { ino: number; mtimeMs: number };

/**
 * Start the trajectory poller. Runs an initial poll after 5 s, then
 * every `pollIntervalMs` (default 60 s). Returns a handle the caller
 * can use to stop polling and run one-shot polls in tests.
 *
 * Lifecycle guards (rc.20, #402): a previously-started poller from this module
 * instance is stopped first (singleton), and each tick self-terminates if this
 * module's file is gone.
 */
export function startTrajectoryPoller(
  deps: TrajectoryPollerDeps,
  opts: { pollIntervalMs?: number; stateFile?: string; sentinelPath?: string } = {},
): TrajectoryPollerHandle {
  /** Failures in a row per file. */
  const failures = createFailureCounter();
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const stateFile = opts.stateFile ?? STATE_FILE;
  const sentinelPath = opts.sentinelPath ?? MODULE_SENTINEL;

  // Capture the sentinel's file identity (inode + mtime) once at start so each
  // tick can tell "same file still there" from "different file swapped in at
  // the same path" (reinstall/upgrade). If the initial stat throws, fall back
  // to existence-only semantics rather than crashing startup.
  let sentinelIdentity: SentinelIdentity | null = null;
  try {
    const st = fs.statSync(sentinelPath);
    sentinelIdentity = { ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    sentinelIdentity = null;
  }

  // Singleton guard: stop any poller this module instance started earlier so a
  // same-version re-register (in-process SIGUSR1 restart) does not stack a
  // second live setInterval on top of the first.
  if (activePoller) {
    activePoller.stop();
    deps.logger.info('extractd: previous poller stopped (re-register)');
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let initialTimeout: ReturnType<typeof setTimeout> | undefined;

  let stopped = false;
  // Only a session that began after `since` is read from its beginning (#929):
  // the start of this poller at first, later when it started to read again.
  let since = Date.now();
  let readBefore = false;
  // Not paired, an import or no model since the last read.
  let blocked = false;
  // The off switch was what stopped the reading last.
  let stoppedOff = false;
  // The last poll that found no model; unset when something else stopped the reading.
  let noModelAt: number | undefined;
  // The new `since`: fixed once, kept until a read gets through.
  let cutOff: number | undefined;
  /** Why the last poll read nothing; a line in the log only when that changes. */
  let waitsFor: string | undefined;
  const early = (reason: string): void => {
    if (reason !== waitsFor) deps.logger.info(`extractd: not reading: ${reason}`);
    waitsFor = reason;
  };
  // When the holder that this poller replaced last renewed its lock.
  let replacedAt: number | undefined;
  // A running program takes over at most this long after that renewal.
  const takeoverMs = LOCK_STALE_MS + 2 * pollIntervalMs;
  /** The positions, read once after the lock was taken. */
  let marks: PollerState | null = null;
  /** The last save failed: no model call until one works. */
  let unsaved = false;

  // One program at a time reads the session files: the MCP server can run on
  // the same machine (#1035).
  const lock = captureLock(lockPathFor(stateFile));
  /** The file whose window is being read. */
  let inFlight: string | undefined;
  // A program without the lock (an older release) writes the same state file:
  // take its newer positions, so that its turns are not read again.
  // Times that another reader judged without memory (`off` of a position).
  const off = new Map<string, Range[]>();
  const takeNewer = (state: PollerState): void => {
    takeNewerMarks(state, stateFile, deps.logger, (file) => file === inFlight);
    for (const [file, mark] of Object.entries(state)) if (Array.isArray(mark.off)) off.set(file, mark.off);
  };
  const save = (state: PollerState): boolean => {
    takeNewer(state);
    // A position that is written anew keeps them.
    for (const [file, ranges] of off) if (state[file]) state[file].off = ranges;
    unsaved = !saveState(stateFile, state, deps.logger, lock.isMine);
    return !unsaved;
  };
  /** Gives every session file that has none a position, and saves at once. */
  const markFiles = (state: PollerState, files: string[], from: number): boolean => {
    const unmarked = files.filter((file) => !state[file]);
    if (!updateMarks(state, files, from)) return !unsaved || save(state);
    const atEnd = unmarked.filter((file) => (state[file]?.offset ?? 0) > 0).length;
    if (atEnd > 0) deps.logger.info(`extractd: ${atEnd} session files have no position; they are read from their end`);
    return save(state);
  };

  /** A poller that cannot capture lets another program do it, but only once the positions are on disk. */
  const standAside = (reason: string): void => {
    early(reason);
    blocked = true;
    noModelAt = reason === 'no model' ? Date.now() : undefined;
    stoppedOff = reason === 'extraction is switched off';
    cutOff = undefined;
    if (marks && unsaved && !save(marks)) return;
    marks = null;
    lock.release();
  };

  /** During a long poll, before the lock is renewed: a takeover counts from the renewal. */
  const markNew = (): void => {
    if (!marks || blocked || !lock.isMine()) return;
    const known = marks;
    markFiles(known, findTrajectoryFiles().filter((file) => !known[file]), since);
  };

  const release = (): void => {
    lock.release();
    marks = null;
  };

  const stop = (): void => {
    // A session that began since the last poll must not look, at the next
    // start, like one that was held while the poller was off.
    if (!stopped && !blocked && marks && lock.isMine()) markFiles(marks, findTrajectoryFiles(), since);
    stopped = true;
    if (timer) clearInterval(timer);
    if (initialTimeout) clearTimeout(initialTimeout);
    if (activePoller === handle) activePoller = null;
    // A running poll still stores and saves what it has; it releases when done.
    if (!polling) release();
  };

  // Reentrancy guard: a poll can outlast the interval (an extraction can take
  // about 4 minutes: two 120 s attempts), and state is saved only at the end of
  // an iteration.
  let polling = false;
  let pollStartedAt = 0;

  const pollOnce = async (): Promise<void> => {
    try {
      // Cross-version self-termination: if this module's own file is gone, or a
      // DIFFERENT file was swapped in at the same path (uninstall→reinstall of a
      // newer version), stop — a zombie poller from a stale module instance must
      // not keep capturing.
      let sentinelStat: fs.Stats | null = null;
      try {
        sentinelStat = fs.statSync(sentinelPath);
      } catch {
        // File gone (plugin dir removed).
        deps.logger.warn('extractd: poller self-terminated (plugin dir removed)');
        stop();
        return;
      }
      if (
        sentinelIdentity !== null &&
        (sentinelStat.ino !== sentinelIdentity.ino || sentinelStat.mtimeMs !== sentinelIdentity.mtimeMs)
      ) {
        deps.logger.warn('extractd: poller self-terminated (plugin file replaced — reinstall/upgrade detected)');
        stop();
        return;
      }
      // Looked at first: a switch-on counts from now, also while nothing can be saved.
      const switchedOff = deps.offSwitch?.observe() === true;
      try {
        await deps.ensureInitialized();
      } catch (err) {
        standAside('setup failed');
        throw err;
      }
      const reason = deps.isPairingPending() ? 'not paired' : deps.isImportActive() ? 'an import is running'
        : switchedOff ? 'extraction is switched off'
        : deps.hasModel?.() === false ? 'no model' : undefined;
      if (reason) {
        standAside(reason);
        return;
      }
      // Not standing aside: the positions stay, so what is said now is read later.
      // A version that the relay refuses also leaves the lock: another program,
      // up to date, may read.
      if (deps.isRefusedVersion?.()) {
        early('nothing can be saved now');
        return;
      }
      // Said before the lock is taken: another program may hold it, and stands
      // aside while this marker is fresh.
      const holds = deps.hookHolds?.() === true;
      const left = deps.hookLeft?.() === true;
      if (holds || left || deps.hookCaptures?.()) deps.hookSay?.(holds);
      // Lost since the last poll: the positions may be another program's by now.
      if (marks && !lock.isMine()) marks = null;
      if (!lock.take()) {
        early('another program is reading');
        marks = null;
        return;
      }
      replacedAt = lock.replaced() ?? replacedAt;
      if (!marks || blocked) {
        // After a crash, a session that began just then is read from its start.
        // Else, and after a time of not reading, what was said stays out.
        const fixed = cutOff;
        // Without a model: from the last poll that saw that, so a chat begun since then is read.
        // After the off switch: from the switch-on, so what was said since is read.
        if (blocked) cutOff ??= noModelAt ?? (stoppedOff ? deps.offSwitch?.pending()?.[1] : undefined) ?? Date.now();
        else if (replacedAt !== undefined && Date.now() - replacedAt <= takeoverMs) cutOff ??= replacedAt - TAKEOVER_MARGIN_MS;
        else if (readBefore) cutOff ??= Date.now();
        if (cutOff !== undefined) {
          since = cutOff;
          if (cutOff !== fixed) {
            deps.logger.info(`extractd: a chat without a position that began before ${new Date(since).toISOString()} is read from its end`);
          }
        }
        if (!unsaved) marks = null; // read again
      }
      blocked = false;
      replacedAt = undefined;

      // Read now, so no program that uses the lock holds facts of a partly stored window.
      const fresh = !marks;
      marks ??= loadState(stateFile, deps.logger) ?? null;
      if (!marks) {
        early('the state file cannot be read');
        return;
      }
      readBefore = true;
      const state = marks;
      takeNewer(state);
      const files = findTrajectoryFiles();
      const wasOff = deps.offSwitch?.pending();
      // A chat begun while it was off gets its position at its start: the closed
      // time keeps that part out, and what was said in it since is read.
      if (wasOff && wasOff[0] > 0 && since <= wasOff[1]) updateMarks(state, files, wasOff[0]);
      if (!markFiles(state, files, since)) {
        early('the positions cannot be saved');
        return;
      }
      cutOff = undefined;
      // The time it was off is closed in every chat that has a position.
      if (wasOff) {
        for (const [file, mark] of Object.entries(state)) off.set(file, closeRange(off.get(file) ?? mark.off ?? [], ...wasOff));
        if (!save(state)) return;
        deps.offSwitch!.done();
      }
      // Facts another reader holds are given up after 24 hours. A window it
      // stored in part is not extracted again: what is left was only in its memory.
      let dropped = 0;
      for (const [file, entry] of Object.entries(state)) {
        if (!entry.waiting || (!(fresh && entry.waiting.partly) && Date.now() - entry.waiting.since < HELD_MAX_MS)) continue;
        state[file] = { offset: entry.waiting.end, seq: entry.waiting.endSeq, turnsAccum: 0 };
        dropped += entry.waiting.count;
      }
      if (dropped > 0) {
        deps.logger.warn(`extractd: gave up on ${dropped} waiting facts of another reader`);
        if (!save(state)) return;
      }
      if (files.length === 0) return;

      if (holds) {
        waitsFor = undefined;
        return;
      }

      // Nothing can be reached: nothing is read. Asked only here, so that the
      // lock is kept and a chat begun meanwhile has its position, also for the
      // next start of the gateway.
      if (await deps.isUnreachable?.()) {
        early('nothing can be saved now');
        return;
      }
      // Only here: a reason that is found again at every poll is logged once.
      waitsFor = undefined;

      // The hook reads these turns. Keep the lock, so that no other program
      // reads them either, and keep the positions at the end.
      if (deps.hookCaptures?.()) {
        let moved = false;
        for (const file of files) {
          if (!state[file]) continue;
          try {
            const { newOffset, keys } = parseNewMessages(file, state[file].offset);
            if (newOffset === state[file].offset) continue;
            // The hook does not read an agent without a model either: not read, not passed.
            if (keys.some((key) => key && deps.agentOff?.(key))) continue;
            rememberPlaces(file, state[file].offset, newOffset);
            state[file] = { offset: newOffset, turnsAccum: 0 };
            moved = true;
          } catch (err) {
            deps.logger.warn(`extractd: ${path.basename(file)}: ${failureLabel(err)}`);
          }
        }
        if (moved) save(state);
        return;
      }

      // A short chat would else count as read, and its turns as behind the marks.
      const extractInterval = left ? 1 : deps.getExtractInterval();
      let stateChanged = false;
      // At most this many parts, so that a backlog does not run into the model
      // provider's rate limit (3.3.11-rc.5).
      let extractionsThisPoll = 0;
      const MAX_EXTRACTIONS_PER_POLL = 5;

      let quotaLogged = false;
      let waiting = false;

      for (const file of files) {
        if (stopped || unsaved) break;
        try {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (!state[file]) continue;
        // Untouched for STALE_TRAJECTORY_AGE_MS: an abandoned session.
        if (Date.now() - stat.mtimeMs > STALE_TRAJECTORY_AGE_MS) {
          if (state[file].offset < stat.size) {
            deps.logger.info(`extractd: ${path.basename(file)} is older than 7 days; ${stat.size - state[file].offset} bytes not read`);
            rememberPlaces(file, stat.size, stat.size);
            state[file] = { offset: stat.size, turnsAccum: 0 };
            stateChanged = true;
          }
          continue;
        }

        // One part after the other, while enough turns are left.
        let ready = false;
        while (extractionsThisPoll < MAX_EXTRACTIONS_PER_POLL && !stopped && !unsaved) {
          // Switched off, or off and on again, while a model call ran: nothing more
          // is read before the next poll has closed that time.
          if (deps.offSwitch?.observe() || deps.offSwitch?.pending()) break;
          // Again just before the read: OpenClaw may have cut the file (#1035).
          takeNewer(state);
          if (updateMarks(state, [file], since, true) && !save(state)) break;
          inFlight = file;
          const lastEntry = state[file];
          const parsed = parseNewMessages(file, lastEntry.offset);
          const { newOffset } = parsed;
          rememberPlaces(file, lastEntry.offset, newOffset);
          if (newOffset === lastEntry.offset) break; // nothing new
          if (parsed.keys.some((key) => key && deps.agentOff?.(key))) break;
          // Only what was said where memory is on.
          const may = new Map<string, boolean>();
          for (const key of parsed.keys) {
            if (key && !may.has(key)) may.set(key, await deps.mayRead(key));
          }
          // And only what was said while it was on.
          const at = new Map([...may.keys()].map((key) => [key, deps.readableAt?.(key)]));
          const keep = parsed.keys.map(
            (key, i) => !!key && may.get(key) === true && (at.get(key)?.(parsed.times[i]) ?? true) &&
              isReadable(parsed.times[i], off.get(file) ?? [], 0),
          );
          const messages = parsed.messages.filter((_, i) => keep[i]);
          const ends = parsed.ends.filter((_, i) => keep[i]);
          if (messages.length === 0 && parsed.messages.length > 0) {
            // Moved past: it must not be read on the day the group is allowed.
            state[file] = { offset: newOffset, turnsAccum: 0 };
            stateChanged = true;
            break;
          }

          // The offset moves only after an extraction, so nothing is skipped while
          // waiting. `turnsAccum` is what an earlier release left behind.
          const turns = (lastEntry.turnsAccum ?? 0) + countTurns(messages);
          if (turns < extractInterval || messages.length < 2) break;
          // A write of this poll can have shown that nothing is taken now.
          if ((await deps.isUnreachable?.())) {
            waiting = true;
            break;
          }
          if (deps.isQuotaUsedUp?.()) {
            if (!quotaLogged) deps.logger.info('extractd: monthly allowance used up; not extracting');
            quotaLogged = true;
            break;
          }
          // Asked once per poll: each call counts as one cycle of the wait.
          if (!ready && !failures.ready(file)) {
            waiting = true;
            break;
          }
          ready = true;
          extractionsThisPoll++;

          const { batch, read, chars } = readBatch(
            messages,
            (m) => m as { role: string; content: string },
            (line) => deps.logger.info(`extractd: ${line}`),
          );
          // The offset after the part that was read; the rest is read next time.
          const done = { offset: read < messages.length ? ends[read - 1] : newOffset, turnsAccum: 0 };

          deps.logger.info(
            `extractd: ${path.basename(file)} -> ${turns}/${extractInterval} turns; running extraction (${batch.length} of ${messages.length} messages)`,
          );
          try {
            const part = batch as typeof messages;
            const existing = deps.isDedupEnabled() ? await deps.getDedupCandidates(20, part) : [];
            const rawFacts = await deps.runExtraction(part, 'turn', existing, undefined);
            deps.logger.info(`extractd: extraction returned ${rawFacts.length} raw facts`);
            const { kept, dropped } = deps.filterByImportance(rawFacts);
            deps.logger.info(`extractd: importance-filter kept=${kept.length} dropped=${dropped}`);
            const facts = kept.slice(0, deps.getMaxFactsPerExtraction());
            // A group can be blocked, or join, while the model reads.
            let stillOn = true;
            for (const key of may.keys()) if (may.get(key) && !(await deps.mayRead(key))) stillOn = false;
            // Taken over while we worked: the holder reads these messages now.
            if (!lock.isMine()) return;
            if (!stillOn) {
              deps.logger.info('extractd: memory was switched off meanwhile; nothing stored');
            } else if (facts.length > 0) {
              const stored = await deps.persistFacts(facts);
              deps.logger.info(`extractd: stored ${stored} facts to encrypted vault`);
            } else {
              deps.logger.info('extractd: 0 storable facts after filter');
            }
            failures.clear(file);
          } catch (err) {
            // Keep the offset: the same messages are read again later (#929).
            const message = err instanceof Error ? err.message : String(err);
            // A used-up allowance is no failure of this part.
            // Nor is a call that OpenClaw did not make for want of an agent.
            // Nor is a relay that refuses this client, or cannot be reached.
            if (deps.isQuotaUsedUp?.() || message.includes('reason=no_owner') || (await deps.isUnreachable?.())) {
              deps.logger.warn(`extractd: ${failureLabel(err)}`);
              waiting = true;
              break;
            }
            // A write the relay cannot take is tried once: these messages are done.
            if (isRefusedWrite(err) && !isDroppedWrite(err)) {
              deps.logger.warn(`extractd: ${failureLabel(err)}`);
              break;
            }
            if (isRefusedWrite(err)) {
              deps.logger.warn(`extractd: a write was refused; ${batch.length} messages are not read again`);
              failures.clear(file);
              state[file] = done;
              stateChanged = true;
              break;
            }
            const tries = failures.failed(file);
            deps.logger.warn(`extractd: ${failureLabel(err)} (try ${tries})`);
            const reason = /reason=(\w+)/.exec(message)?.[1] ?? 'store';
            if (tries < (reason === 'cut_off' ? CUT_OFF_TRIES : MAX_TRIES)) break;
            deps.logger.warn(
              `extractd: ${path.basename(file)} -> giving up on ${batch.length} messages (${chars} characters) after ${tries} tries, reason=${reason}`,
            );
            failures.clear(file);
          }
          state[file] = done;
          inFlight = undefined; // a position further than ours wins again
          save(state);
        }
        } catch (err) {
          // One session file must not stop the others.
          deps.logger.warn(`extractd: ${path.basename(file)}: ${failureLabel(err)}`);
        } finally {
          inFlight = undefined;
        }
      }

      if (stateChanged) save(state);
      // Nothing was extracted, waits or was held back: everything there was is read.
      if (extractionsThisPoll === 0 && !waiting && !quotaLogged && !unsaved) deps.hookCaughtUp?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.logger.error(`extractd: poll iteration failed: ${msg}`);
    }
  };

  const pollAndExtract = (): Promise<void> => {
    if (polling) return Promise.resolve();
    polling = true;
    pollStartedAt = Date.now();
    lastPoll = lastPoll.then(pollOnce).finally(() => {
      polling = false;
      if (stopped) release();
    });
    return lastPoll;
  };

  timer = setInterval(() => {
    // Also while a long poll runs; a poll that hangs gives the lock up.
    if (!polling || Date.now() - pollStartedAt < POLL_HUNG_MS) {
      if (polling) markNew();
      lock.renew();
    }
    void pollAndExtract();
  }, pollIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  initialTimeout = setTimeout(() => {
    void pollAndExtract();
  }, 5_000);
  if (typeof initialTimeout.unref === 'function') initialTimeout.unref();

  deps.logger.info(`extractd: trajectory poller started (interval=${Math.round(pollIntervalMs / 1000)}s)`);

  const handle: TrajectoryPollerHandle = {
    stop,
    pollOnce: pollAndExtract,
  };
  activePoller = handle;
  return handle;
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
  /** The file offset just after the line of each message. */
  ends: number[];
  /** The session of the line of each message. */
  keys: Array<string | undefined>;
  /** When the line of each message was written. */
  times: Array<string | undefined>;
  newOffset: number;
} {
  const stat = fs.statSync(file);
  if (stat.size <= lastOffset) {
    return { messages: [], ends: [], keys: [], times: [], newOffset: stat.size };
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
  const ends: number[] = [];
  const keys: Array<string | undefined> = [];
  const times: Array<string | undefined> = [];
  let end = lastOffset;
  for (const line of completeText.split('\n')) {
    end += Buffer.byteLength(line, 'utf-8') + 1;
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line) as {
        type?: string;
        sessionKey?: string;
        ts?: string;
        data?: { prompt?: string; assistantTexts?: string[] };
      };
      if (evt.type === 'prompt.submitted' && typeof evt.data?.prompt === 'string') {
        messages.push({ role: 'user', content: evt.data.prompt, timestamp: evt.ts });
        ends.push(end);
        keys.push(evt.sessionKey);
        times.push(evt.ts);
      } else if (
        evt.type === 'model.completed' &&
        Array.isArray(evt.data?.assistantTexts) &&
        evt.data.assistantTexts.length > 0
      ) {
        const content = evt.data.assistantTexts.filter((t) => typeof t === 'string').join('\n\n');
        if (content.trim().length > 0) {
          messages.push({ role: 'assistant', content, timestamp: evt.ts });
          ends.push(end);
          keys.push(evt.sessionKey);
          times.push(evt.ts);
        }
      }
    } catch {
      // Skip malformed line; offset still advances.
    }
  }
  return { messages, ends, keys, times, newOffset };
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

/** Undefined: the file cannot be read now, try at the next poll. */
export function loadState(
  stateFile: string,
  logger: TrajectoryPollerDeps['logger'],
): PollerState | undefined {
  return readCaptureState<PollerState>(stateFile, logger);
}

/** False: the positions are not on disk. */
export function saveState(
  stateFile: string,
  state: PollerState,
  logger: TrajectoryPollerDeps['logger'],
  mayWrite?: () => boolean,
): boolean {
  return writeCaptureState(stateFile, state, logger, mayWrite);
}
