// GENERATED from mcp/src/capture/capture-state.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * What the programs that read the OpenClaw session files share: one lock, so
 * that only one of them reads at a time, and the state file with a mark for
 * each chat. The MCP server holds the source; the plugin gets a copy
 * (skill/scripts/sync-forget.mjs), so this file imports Node modules only.
 * Format and rules: docs/specs/totalreclaw/client-consistency.md,
 * "Automatic capture".
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------

/** A holder whose process is gone is replaced after this long without a renewal. */
export const LOCK_GONE_MS = 3 * 60 * 1000;

/** A holder is replaced after this long without a renewal, whatever its pid says. */
export const LOCK_STALE_MS = 10 * 60 * 1000;

export interface CaptureLock {
  /** Take the lock, or renew it when it is ours. False while another holds it. */
  take(): boolean;
  /** Renew the lock when it is ours. */
  renew(): void;
  isMine(): boolean;
  /** Remove the lock when it is ours. */
  release(): void;
}

export interface CaptureLockTimes {
  goneMs?: number;
  staleMs?: number;
}

/** The lock file that belongs to a state file. */
export function lockPathFor(stateFile: string): string {
  return path.join(path.dirname(stateFile), `${path.basename(stateFile, '.json')}.lock`);
}

function lookAt(file: string): { pid?: number; token?: string; renewedMs: number } | undefined {
  try {
    const renewedMs = fs.statSync(file).mtimeMs;
    try {
      const holder = (JSON.parse(fs.readFileSync(file, 'utf-8')) ?? {}) as { pid?: number; token?: string };
      return { pid: holder.pid, token: holder.token, renewedMs };
    } catch {
      return { renewedMs }; // Being written, or damaged: only its age counts.
    }
  } catch {
    return undefined;
  }
}

function processIsGone(pid: number | undefined): boolean {
  if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
  try {
    process.kill(pid as number, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function createExclusive(file: string, body: string): boolean {
  try {
    fs.writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

export function captureLock(lockFile: string, times: CaptureLockTimes = {}): CaptureLock {
  const goneMs = times.goneMs ?? LOCK_GONE_MS;
  const staleMs = times.staleMs ?? LOCK_STALE_MS;
  const token = randomBytes(16).toString('hex');
  const body = () => JSON.stringify({ pid: process.pid, token, since: Date.now() });
  const guard = `${lockFile}.take`;

  const isMine = () => lookAt(lockFile)?.token === token;

  const isFree = (): boolean => {
    const holder = lookAt(lockFile);
    if (!holder) return true;
    const age = Date.now() - holder.renewedMs;
    return age > staleMs || (age > goneMs && processIsGone(holder.pid));
  };

  const renew = () => {
    if (!isMine()) return;
    try {
      const now = new Date();
      // Only the time changes, so a renewal never writes over another holder.
      fs.utimesSync(lockFile, now, now);
    } catch {
      // Gone just now: the next take() makes it again.
    }
  };

  const take = (): boolean => {
    if (isMine()) {
      renew();
      return true;
    }
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    if (createExclusive(lockFile, body())) return true;
    if (!isFree()) return false;
    // Two programs may see the same old lock. Only the one that makes the guard
    // file may remove it, and it looks at the lock again first.
    if (!createExclusive(guard, body())) {
      const left = lookAt(guard);
      if (left && Date.now() - left.renewedMs > goneMs) fs.rmSync(guard, { force: true });
      return false;
    }
    try {
      if (!isFree()) return false;
      fs.rmSync(lockFile, { force: true });
      return createExclusive(lockFile, body());
    } finally {
      fs.rmSync(guard, { force: true });
    }
  };

  const release = () => {
    try {
      if (isMine()) fs.rmSync(lockFile, { force: true });
    } catch {
      // It goes stale and the next program takes it.
    }
  };

  return { take, renew, isMine, release };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/** The part of a chat's entry that this file reads. Programs may keep more. */
export interface CaptureMark {
  /** Byte offset of the first message that was not consumed. */
  offset: number;
  turnsAccum?: number;
  waiting?: { since: number; end: number; count: number; partly?: boolean };
}

export interface CaptureLog {
  warn(message: string): void;
}

/** Write a 0600 file in one step: temp file, fsync, rename. */
function writePrivateFile(file: string, body: string, mayWrite: () => boolean): void {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, body, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Asked here, after the slow part: a holder that was suspended meanwhile
    // must not put its old state over the new one.
    if (mayWrite()) fs.renameSync(tmp, file);
    else fs.rmSync(tmp, { force: true });
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMark(value: unknown): boolean {
  if (!isObject(value) || !Number.isFinite(value.offset) || (value.offset as number) < 0) return false;
  const waiting = value.waiting;
  return waiting === undefined || (isObject(waiting) && ['since', 'end', 'count'].every((k) => Number.isFinite(waiting[k])));
}

/** Put a mark at the end of the chat (`atEnd`) or at its beginning. False when the file is gone. */
function setMark(marks: Record<string, CaptureMark>, chat: string, atEnd: boolean): boolean {
  try {
    const { size } = fs.statSync(chat);
    marks[chat] = { offset: atEnd ? size : 0, turnsAccum: 0 };
    return true;
  } catch {
    delete marks[chat];
    return false;
  }
}

/** `mayWrite` is the holder's `lock.isMine`. */
export function writeCaptureState(
  stateFile: string,
  state: object,
  log: CaptureLog,
  mayWrite: () => boolean = () => true,
): void {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    writePrivateFile(stateFile, JSON.stringify(state, null, 2), mayWrite);
  } catch (err) {
    log.warn(`extractd: state save failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The stored marks. No file: empty. A file that cannot be read or has another
 * shape: the chats concerned continue from their end, because reading old
 * chats again could bring back what was forgotten. That is written at once.
 */
export function readCaptureState<T extends Record<string, CaptureMark>>(
  stateFile: string,
  log: CaptureLog,
  listChats: () => string[],
): T {
  let parsed: unknown;
  for (let attempt = 1; ; attempt++) {
    try {
      if ((fs.statSync(stateFile).mode & 0o077) !== 0) fs.chmodSync(stateFile, 0o600);
      parsed = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {} as T;
      if (attempt > 1) break;
      // A program without the lock may be writing it just now.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }

  const whole = isObject(parsed);
  const state = (whole ? parsed : {}) as Record<string, CaptureMark>;
  const bad = whole ? Object.keys(state).filter((chat) => !isMark(state[chat])) : listChats();
  if (whole && bad.length === 0) return state as T;

  log.warn(`extractd: the state file is damaged; ${whole ? `${bad.length} chats` : 'all chats'} continue from their end`);
  for (const chat of bad) setMark(state, chat, true);
  writeCaptureState(stateFile, state, log);
  return state as T;
}

/**
 * Give every chat without a mark one. `atStart` (the first poll after a start,
 * a take-over or a time without capture): at its end, so what was said
 * meanwhile stays out. Later: at its beginning, the chat is new. True when a
 * mark was added; save the state then, at once.
 */
export function markNewChats(state: Record<string, CaptureMark>, chats: string[], atStart: boolean): boolean {
  let added = false;
  for (const chat of chats) {
    if (!state[chat] && setMark(state, chat, atStart)) added = true;
  }
  return added;
}
