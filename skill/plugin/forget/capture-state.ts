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
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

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
  /** When the holder that the last take() replaced had renewed its lock. */
  replaced(): number | undefined;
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
    // A full disk can leave an empty file, which would count as a held lock.
    if ((err as NodeJS.ErrnoException).code === 'ENOSPC') fs.rmSync(file, { force: true });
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

  let replacedAt: number | undefined;

  const take = (): boolean => {
    replacedAt = undefined;
    if (isMine()) {
      renew();
      return true;
    }
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    if (createExclusive(lockFile, body())) return true;
    if (!isFree()) return false;
    // Two programs may see the same old lock. Only the one that makes the guard
    // file may remove it, and it looks at the lock again first.
    // Without the guard, a late remover could delete a lock that was just made.
    if (!createExclusive(guard, body())) {
      const left = lookAt(guard);
      if (left && Math.abs(Date.now() - left.renewedMs) > goneMs) fs.rmSync(guard, { force: true });
      return false;
    }
    try {
      if (!isFree()) return false;
      const left = lookAt(lockFile)?.renewedMs;
      fs.rmSync(lockFile, { force: true });
      if (!createExclusive(lockFile, body())) return false;
      replacedAt = left;
      return true;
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

  return { take, renew, isMine, release, replaced: () => replacedAt };
}

// ---------------------------------------------------------------------------
// The agent_end hook of the plugin
// ---------------------------------------------------------------------------

// Where that hook captures, a reader must not read the same turns, also a
// reader in another program that holds the lock. The plugin keeps a marker file
// fresh; while it is fresh, a reader moves its marks on without reading.

/** How long turns left behind an old 'hold' are waited for: a reader in another program has read them by then. */
const LEFT_MS = 60 * 60 * 1000;

/** A marker older than this says that the hook does not capture any more. */
export const HOOK_FRESH_MS = LOCK_GONE_MS;

const hookMarkFor = (stateFile: string) => path.join(path.dirname(stateFile), 'extract-hook.active');

// It is empty while the hook captures. 'hold' (allowance used up): no reader
// reads or moves, so that those turns stay unread. 'read' (only the hook cannot
// store): a reader in another program goes on, as with 'left' (see hookWantsAll).

const defaultStateFile = () => path.join(os.homedir(), '.totalreclaw', 'extract-state.json');

/** The marker's word while it is fresh. */
function hookWordNow(stateFile: string): string | undefined {
  try {
    const marker = hookMarkFor(stateFile);
    if (Math.abs(Date.now() - fs.statSync(marker).mtimeMs) > HOOK_FRESH_MS) return undefined;
    return fs.readFileSync(marker, 'utf-8');
  } catch {
    return undefined;
  }
}

/** What the hook says now; undefined when its marker is old or not there. */
export function hookMarker(stateFile = defaultStateFile()): 'capture' | 'hold' | undefined {
  const word = hookWordNow(stateFile);
  // Another word, of a later version, is not taken to mean that the hook captures.
  return word === '' ? 'capture' : word === 'hold' ? 'hold' : undefined;
}

/** 'left': turns are behind an old hold. A reader then reads short chats too. */
export function hookWantsAll(stateFile = defaultStateFile()): boolean {
  return hookWordNow(stateFile) === 'left';
}

/**
 * The hook's side, one per run of the plugin. A 'hold' that an earlier run left
 * means that the turns behind it are in no memory: this run then lets no mark
 * move unread until a reader has caught up. Some turns may be read twice.
 */
export function hookSays(stateFile = defaultStateFile()) {
  const marker = hookMarkFor(stateFile);
  let left = false;
  const since = Date.now();
  /** Another program may hold the lock, so this one's reader cannot say when it has caught up. */
  const waitingForLeft = () => left && Date.now() - since < LEFT_MS;
  try {
    left = ['hold', 'read', 'left'].includes(fs.readFileSync(marker, 'utf-8'));
  } catch {
    // No marker: nothing was held.
  }
  let allowanceOut = false;
  let ownTrouble = false;
  return {
    /** Stuck once, held until something is stored: an allowance that is tried again is not one that is back. */
    holds(allowance: boolean, own: boolean): boolean {
      allowanceOut ||= allowance;
      ownTrouble ||= own;
      return allowanceOut || ownTrouble;
    },
    stored(): void {
      allowanceOut = ownTrouble = false;
    },
    /** False when the readers must go on reading although the hook captures. */
    moves: () => !waitingForLeft(),
    /** A reader has read all there was: nothing is left behind the old 'hold'. */
    caughtUp(): void {
      left = false;
    },
    say(stuck: boolean): void {
      try {
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        // 'read': only the hook is stuck (its model); another reader may still store.
        const word = !stuck ? (waitingForLeft() ? 'left' : '') : ownTrouble && !allowanceOut ? 'read' : 'hold';
        fs.writeFileSync(marker, word, { mode: 0o600 });
        const now = new Date();
        fs.utimesSync(marker, now, now); // writing nothing need not change the time
      } catch {
        // Without the marker a turn may be captured twice; nothing is lost.
      }
    },
  };
}

// ---------------------------------------------------------------------------
// State file
// ---------------------------------------------------------------------------

/** The part of a chat's entry that this file reads. Programs may keep more. */
export interface CaptureMark {
  /** Byte offset of the first message that was not consumed. */
  offset: number;
  turnsAccum?: number;
  /** The number of the last event before `offset`; finds the place in a file that was cut at the front. */
  seq?: number;
  /** A hash of the last line before `offset`, where it has no number of its own. */
  line?: string;
  waiting?: { since: number; end: number; endSeq?: number; endLine?: string; count: number; partly?: boolean };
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
  if (value.seq !== undefined && !Number.isFinite(value.seq)) return false;
  const waiting = value.waiting;
  return (
    waiting === undefined ||
    (isObject(waiting) && isOffset(waiting.end) && Number.isFinite(waiting.since) && Number.isFinite(waiting.count))
  );
}

// ---------------------------------------------------------------------------
// Places in a session file
// ---------------------------------------------------------------------------

// OpenClaw up to 2026.7 keeps a session file at 10 MB: it writes the file again
// without its oldest lines, so a byte offset alone then points to a wrong place.
// Each event has a number that goes on (`sourceSeq`; else its time).

const CHUNK = 64 * 1024;

/** What names a line: its number, and a hash when that number is only a time, which lines can share. */
interface Place {
  order?: number;
  hash?: string;
}

const hashOf = (line: string) => createHash('sha256').update(line).digest('hex').slice(0, 16);

function placeOf(line: string): Place {
  try {
    const event = JSON.parse(line) as { sourceSeq?: unknown; ts?: string };
    if (Number.isFinite(event.sourceSeq)) return { order: event.sourceSeq as number };
    const ts = Date.parse(event.ts ?? '');
    return Number.isFinite(ts) ? { order: ts, hash: hashOf(line) } : {};
  } catch {
    return {};
  }
}

/** The line that ends at `offset`; empty when none ends there. */
function placeAt(chat: string, offset: number): Place {
  if (offset <= 0) return {};
  const fd = fs.openSync(chat, 'r');
  try {
    for (let size = Math.min(offset, CHUNK); ; size = Math.min(offset, size * 4)) {
      const buf = Buffer.alloc(size);
      const read = fs.readSync(fd, buf, 0, size, offset - size);
      if (read < size || buf[size - 1] !== 10) return {};
      const start = size > 1 ? buf.lastIndexOf(10, size - 2) : -1;
      if (start >= 0 || size === offset) return placeOf(buf.toString('utf-8', start + 1, size - 1));
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** The complete lines of `buf`, each with the position just after it. */
function* lines(buf: Buffer): Generator<{ start: number; end: number; text: string }> {
  for (let start = 0, at = buf.indexOf(10); at >= 0; start = at + 1, at = buf.indexOf(10, start)) {
    yield { start, end: at + 1, text: buf.toString('utf-8', start, at) };
  }
}

/** Just after the line with this hash; else where the first event after number `order` starts; else the end of the last complete line. */
function placeAfter(chat: string, order: number, hash?: string): number {
  const all = [...lines(fs.readFileSync(chat))];
  const same = hash === undefined ? undefined : all.find((line) => hashOf(line.text) === hash);
  if (same) return same.end;
  for (const line of all) {
    const found = placeOf(line.text).order;
    if (found !== undefined && found > order) return line.start;
  }
  return all.length > 0 ? all[all.length - 1].end : 0;
}

/** The lines at the places of the last read of each file, for the marks saved after it. */
const readPlaces = new Map<string, Map<number, Place>>();

/** Call after the lines from `from` to `to` were read, before the file can change. */
export function rememberPlaces(chat: string, from: number, to: number): void {
  const places = new Map<number, Place>();
  try {
    places.set(from, placeAt(chat, from));
    const fd = fs.openSync(chat, 'r');
    try {
      const buf = Buffer.alloc(Math.max(0, to - from));
      fs.readSync(fd, buf, 0, buf.length, from);
      for (const line of lines(buf)) {
        const place = placeOf(line.text);
        if (place.order !== undefined) places.set(from + line.end, place);
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // The next updateMarks takes the number from the file.
  }
  readPlaces.set(chat, places);
}

/** Per state file: the offsets that this program last read or wrote there. */
const seenMarks = new Map<string, Map<string, number>>();

const noteSeenMarks = (stateFile: string, state: object): void => {
  const offsets = Object.entries(state as Record<string, CaptureMark>).map(([chat, mark]) => [chat, mark.offset] as const);
  seenMarks.set(stateFile, new Map(offsets));
};

/** Write the marks. False when they are not on disk now. `mayWrite` is the holder's `lock.isMine`. */
export function writeCaptureState(
  stateFile: string,
  state: object,
  log: CaptureLog,
  mayWrite: () => boolean = () => true,
): boolean {
  for (const [chat, mark] of Object.entries(state as Record<string, CaptureMark>)) {
    const places = readPlaces.get(chat);
    if (!places || !isObject(mark)) continue;
    mark.seq ??= places.get(mark.offset)?.order;
    mark.line ??= places.get(mark.offset)?.hash;
    if (mark.waiting) {
      mark.waiting.endSeq ??= places.get(mark.waiting.end)?.order;
      mark.waiting.endLine ??= places.get(mark.waiting.end)?.hash;
    }
  }
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const written = writePrivateFile(stateFile, JSON.stringify(state, null, 2), mayWrite);
    if (written) noteSeenMarks(stateFile, state);
    return written;
  } catch (err) {
    log.warn(`extractd: state save failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** State files that could not be read at the last try. */
const unreadable = new Set<string>();

/**
 * The stored marks, read once by the program that took the lock. Undefined when
 * the file cannot be read now: a program without the lock may be writing it, so
 * try at the next poll. A file that is unreadable twice counts as damaged and
 * gives no marks; `updateMarks` then puts an old chat at its end. Entries of
 * another shape are left out.
 */
export function readCaptureState<T extends Record<string, CaptureMark>>(stateFile: string, log: CaptureLog): T | undefined {
  try {
    if ((fs.statSync(stateFile).mode & 0o077) !== 0) fs.chmodSync(stateFile, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('extractd: the state file could not be made private');
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {} as T;
    if (!unreadable.has(stateFile)) {
      unreadable.add(stateFile);
      return undefined;
    }
  }
  unreadable.delete(stateFile);

  const whole = isObject(parsed);
  const entries = whole ? Object.entries(parsed as Record<string, unknown>) : [];
  const good = entries.filter(([, value]) => isMark(value));
  if (!whole || good.length < entries.length) {
    log.warn('extractd: the state file is damaged; chats without a mark continue from their end');
    try {
      fs.copyFileSync(stateFile, `${stateFile}.damaged`);
      fs.chmodSync(`${stateFile}.damaged`, 0o600);
    } catch {
      // The next save writes over the damaged file all the same.
    }
  }
  const marks = Object.fromEntries(good) as T;
  noteSeenMarks(stateFile, marks);
  return marks;
}

/** Does `offset` stand at the end of a line that is in the file? */
function endsLine(chat: string, offset: number): boolean {
  if (offset === 0) return fs.existsSync(chat);
  try {
    const fd = fs.openSync(chat, 'r');
    try {
      const byte = Buffer.alloc(1);
      return fs.readSync(fd, byte, 0, 1, offset - 1) === 1 && byte[0] === 10;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * A program without the lock (an older release) keeps its marks in the same
 * state file. Take each mark that it moved further, so that what it read is not
 * read again. A mark that this program wrote itself is not taken back (after a
 * cut it moved down), nor one that stands in no line end of the file as it is
 * now. `holds`: chats whose own mark stays. Call before reading and before each
 * write.
 */
export function takeNewerMarks<T extends Record<string, CaptureMark>>(
  state: T,
  stateFile: string,
  log: CaptureLog,
  holds: (chat: string) => boolean = () => false,
): void {
  const before = seenMarks.get(stateFile);
  const disk = readCaptureState<T>(stateFile, log);
  const seen = seenMarks.get(stateFile);
  for (const [chat, other] of Object.entries(disk ?? {})) {
    const was = before?.get(chat);
    if (holds(chat)) {
      // Looked at again once the chat is free.
      if (was === undefined) seen?.delete(chat);
      else seen?.set(chat, was);
      continue;
    }
    const mine: CaptureMark | undefined = state[chat];
    if (other.offset === was || (mine && other.offset <= mine.offset)) continue;
    if (endsLine(chat, other.offset)) (state as Record<string, CaptureMark>)[chat] = other;
  }
}

const FIRST_LINE_MAX = 256 * 1024;

/**
 * When the chat began: the `ts` of its first line. Undefined while that line is
 * not complete; -1 when it gives no time, so nothing proves the chat is new.
 */
function beganAt(chat: string, stat: fs.Stats): number | undefined {
  const fd = fs.openSync(chat, 'r');
  try {
    const head = Buffer.alloc(Math.min(stat.size, FIRST_LINE_MAX));
    const read = fs.readSync(fd, head, 0, head.length, 0);
    const end = head.subarray(0, read).indexOf(10);
    if (end === -1) return stat.size < FIRST_LINE_MAX ? undefined : -1;
    try {
      const ts = Date.parse((JSON.parse(head.toString('utf-8', 0, end)) as { ts?: string }).ts ?? '');
      return Number.isFinite(ts) ? ts : -1;
    } catch {
      return -1;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Where the place after the named line is now, when `offset` no longer is it.
 * The start of a file stays the start: a cut only takes lines from the front.
 */
function placeNow(chat: string, offset: number, order: number | undefined, hash?: string): number {
  if (offset <= 0 || order === undefined) return offset;
  const there = placeAt(chat, offset);
  const same = hash === undefined ? there.order === order : there.hash === hash;
  return same ? offset : placeAfter(chat, order, hash);
}

/** Move a mark of a file that was cut at the front to the same place in the text. True when it moved. */
function follow(chat: string, mark: CaptureMark): boolean {
  const offset = placeNow(chat, mark.offset, mark.seq, mark.line);
  let moved = offset !== mark.offset;
  mark.offset = offset;
  const waiting = mark.waiting;
  if (waiting) {
    const end = placeNow(chat, waiting.end, waiting.endSeq, waiting.endLine);
    moved ||= end !== waiting.end;
    waiting.end = end;
  }
  return moved;
}

/** The size of each file at the last look: only a smaller one can have been cut unnoticed. */
const sizes = new Map<string, number>();

/**
 * Bring the marks up to the chats on disk. A chat without a mark gets position
 * 0 only when it began after `since`, the time this program started to read;
 * any other one starts at its end, so what was said before stays out. A mark
 * of a file that was cut at the front follows its event; one without a number
 * that is behind the end goes to the end. True when a mark changed: save the
 * state then, at once. Call for a chat again, with `reading`, just before it is
 * read: that looks at the place even when the file did not get smaller.
 */
export function updateMarks(
  state: Record<string, CaptureMark>,
  chats: string[],
  since: number,
  reading = false,
): boolean {
  let changed = false;
  for (const chat of chats) {
    try {
      const stat = fs.statSync(chat);
      const shrank = stat.size < (sizes.get(chat) ?? 0);
      sizes.set(chat, stat.size);
      let mark = state[chat];
      let created = false;
      if (!mark) {
        const began = beganAt(chat, stat);
        if (began === undefined) continue;
        mark = state[chat] = { offset: began > since ? 0 : stat.size, turnsAccum: 0 };
        changed = created = true;
      } else if ((reading || shrank || mark.offset > stat.size) && follow(chat, mark)) {
        changed = true;
      } else if (mark.offset > stat.size) {
        mark = state[chat] = { offset: stat.size, turnsAccum: 0 };
        changed = created = true;
      }
      if (mark.seq === undefined && (reading || created)) {
        const { order, hash } = placeAt(chat, mark.offset);
        if (order !== undefined) {
          mark.seq = order;
          if (hash !== undefined) mark.line = hash;
          changed = true;
        }
      }
    } catch {
      // Not readable now: no mark, so it is not read; the next poll looks again.
    }
  }
  return changed;
}
