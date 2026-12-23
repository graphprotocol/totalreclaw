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

/** A holder whose poll runs longer than this stops renewing: it hangs. */
export const POLL_HUNG_MS = 15 * 60 * 1000;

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
    // Either way round: the clock may have been ahead when the lock was renewed.
    const age = Math.abs(Date.now() - holder.renewedMs);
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
      if (left && Math.abs(Date.now() - left.renewedMs) > goneMs) fs.rmSync(guard, { force: true });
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
function writePrivateFile(file: string, body: string, mayWrite: () => boolean): boolean {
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
    if (!mayWrite()) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isOffset = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

function isMark(value: unknown): boolean {
  if (!isObject(value) || !isOffset(value.offset)) return false;
  const waiting = value.waiting;
  return (
    waiting === undefined ||
    (isObject(waiting) && isOffset(waiting.end) && Number.isFinite(waiting.since) && Number.isFinite(waiting.count))
  );
}

/** Write the marks. False when they are not on disk now. `mayWrite` is the holder's `lock.isMine`. */
export function writeCaptureState(
  stateFile: string,
  state: object,
  log: CaptureLog,
  mayWrite: () => boolean = () => true,
): boolean {
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    return writePrivateFile(stateFile, JSON.stringify(state, null, 2), mayWrite);
  } catch (err) {
    log.warn(`extractd: state save failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * The stored marks, read once by the program that took the lock. Entries of
 * another shape are left out, and a file that cannot be read gives none:
 * `updateMarks` then puts an old chat at its end.
 */
export function readCaptureState<T extends Record<string, CaptureMark>>(stateFile: string, log: CaptureLog): T {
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
  const entries = whole ? Object.entries(parsed as Record<string, unknown>) : [];
  const good = entries.filter(([, value]) => isMark(value));
  if (!whole || good.length < entries.length) {
    log.warn('extractd: the state file is damaged; chats without a mark continue from their end');
  }
  return Object.fromEntries(good) as T;
}

const FIRST_LINE_MAX = 256 * 1024;

/**
 * When the chat began: the `ts` of its first line, else the birth of the file.
 * Undefined while the first line is not complete.
 */
function beganAt(chat: string, stat: fs.Stats): number | undefined {
  const fd = fs.openSync(chat, 'r');
  try {
    const head = Buffer.alloc(Math.min(stat.size, FIRST_LINE_MAX));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const end = head.subarray(0, read).indexOf(10);
    if (end === -1) return stat.size < FIRST_LINE_MAX ? undefined : stat.birthtimeMs;
    try {
      const ts = Date.parse((JSON.parse(head.toString('utf-8', 0, end)) as { ts?: string }).ts ?? '');
      if (Number.isFinite(ts)) return ts;
    } catch {
      // Not an event line: the file's own time decides.
    }
    return stat.birthtimeMs;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Bring the marks up to the chats on disk. A chat without a mark gets position
 * 0 only when it began after `since`, the time this program started to read;
 * any other one starts at its end, so what was said before stays out. A mark
 * behind the end of its file goes to the end. True when a mark changed: save
 * the state then, at once.
 */
export function updateMarks(state: Record<string, CaptureMark>, chats: string[], since: number): boolean {
  let changed = false;
  for (const chat of chats) {
    try {
      const stat = fs.statSync(chat);
      const mark = state[chat];
      if (mark) {
        if (mark.offset <= stat.size) continue;
        state[chat] = { offset: stat.size, turnsAccum: 0 };
      } else {
        const began = beganAt(chat, stat);
        if (began === undefined) continue;
        state[chat] = { offset: began >= since ? 0 : stat.size, turnsAccum: 0 };
      }
      changed = true;
    } catch {
      // Not readable now: no mark, so it is not read; the next poll looks again.
    }
  }
  return changed;
}
