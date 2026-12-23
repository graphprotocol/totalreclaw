/**
 * The two files of the group rule, in the TotalReclaw folder, mode 0600.
 * `groups.json` (what is allowed: groups, scheduled jobs) is written only by the
 * owner's command.
 * `groups-seen.json` (what the owner can pick from) decides nothing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const GROUPS_FILE = 'groups.json';
export const SEEN_FILE = 'groups-seen.json';
const MAX_SEEN = 20;
const MAX_NAME = 40;
const MAX_ID = 300;
const STALE_LOCK_MS = 10_000;

export interface SeenGroup {
  id: string;
  name: string;
  first: string;
  date: string;
}

/** The short name of a group in commands. A position in a list can change. */
export function groupCode(gid: string): string {
  return createHash('sha256').update(gid).digest('hex').slice(0, 6);
}

/** A group's name is shown as one short line, without markup or links. */
export function cleanName(name: unknown): string {
  return String(name ?? '')
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*|www\.\S*/gi, ' ')
    .replace(/[<>[\]()`*_~|#"\\{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
}

/** The file as an object with a list under `key`. No file: empty. Anything else throws. */
function readFile(file: string, key: string): { data: Record<string, unknown>; list: unknown[] } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { data: {}, list: [] };
    throw err;
  }
  const data = JSON.parse(text) as Record<string, unknown>;
  const list = data?.[key];
  if (!Array.isArray(list)) throw new Error(`no list "${key}"`);
  return { data, list };
}

const cleanIds = (list: unknown[]): string[] =>
  list.filter((e): e is string => typeof e === 'string' && !!e.trim()).map((e) => e.trim().toLowerCase());

/**
 * What the owner allowed. `broken`: the file is there and cannot be read, so
 * nothing is allowed.
 */
export function readAllowed(dir: string): { allowed: Set<string>; jobs: boolean; broken: boolean } {
  try {
    const { data, list } = readFile(path.join(dir, GROUPS_FILE), 'allowed');
    return { allowed: new Set(cleanIds(list)), jobs: data.jobs === true, broken: false };
  } catch {
    return { allowed: new Set(), jobs: false, broken: true };
  }
}

/** Replace `file` in one step, mode 0600. */
function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * Change `groups.json` under a lock. Only the owner's command gets here. Throws
 * when another writer holds the lock, or when the file is broken (never
 * overwritten).
 */
function change(dir: string, edit: (now: { allowed: string[]; jobs: boolean }) => void): void {
  const file = path.join(dir, GROUPS_FILE);
  const lock = `${file}.lock`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = fs.statSync(lock, { throwIfNoEntry: false });
  if (stale && Date.now() - stale.mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  try {
    const { data, list } = readFile(file, 'allowed');
    const next = { allowed: cleanIds(list), jobs: data.jobs === true };
    edit(next);
    // Fields this version does not know stay.
    writeJson(file, { ...data, ...next });
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Allow or block one group. */
export function setAllowed(dir: string, gid: string, allow: boolean): void {
  const id = gid.trim().toLowerCase();
  change(dir, (now) => {
    now.allowed = now.allowed.filter((e) => e !== id);
    if (allow) now.allowed.push(id);
  });
}

/** Allow or block memory for scheduled jobs. */
export function setJobs(dir: string, allow: boolean): void {
  change(dir, (now) => {
    now.jobs = allow;
  });
}

/** Groups that sent a message, newest last. Empty when unreadable. */
export function seenGroups(dir: string): SeenGroup[] {
  try {
    return readFile(path.join(dir, SEEN_FILE), 'seen')
      .list.filter((e): e is SeenGroup => typeof (e as SeenGroup | null)?.id === 'string')
      .slice(0, MAX_SEEN);
  } catch {
    return [];
  }
}

/**
 * Note a message from a group, for the owner's list. A full list takes no new
 * group, so that the groups already there stay. Never throws.
 */
export function noteSeen(dir: string, gid: string | undefined, name?: unknown, now = new Date()): void {
  if (!gid || gid.length > MAX_ID) return;
  try {
    const seen = seenGroups(dir);
    const old = seen.find((e) => e.id === gid);
    if (!old && seen.length >= MAX_SEEN) return;
    const date = now.toISOString().slice(0, 10);
    const entry: SeenGroup = { id: gid, name: cleanName(name) || old?.name || '', first: old?.first ?? date, date };
    if (old && old.name === entry.name && old.date === date) return;
    writeJson(path.join(dir, SEEN_FILE), { seen: [...seen.filter((e) => e !== old), entry] });
  } catch {
    // The list is a help, never a reason to fail a turn.
  }
}

export const MARKS_FILE = 'groups-marks.json';

/**
 * Sessions that a group message reached since their last reset, with the
 * groups. No file: none. A file that cannot be read throws, so memory is off.
 */
export function readMarks(dir: string): Record<string, string[]> {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, MARKS_FILE), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const marks = (JSON.parse(text) as { marks?: unknown })?.marks;
  if (!marks || typeof marks !== 'object' || Array.isArray(marks)) throw new Error('no marks');
  return marks as Record<string, string[]>;
}

export function addMark(dir: string, sessionKey: string, gid: string): void {
  const marks = readMarks(dir);
  const groups = marks[sessionKey] ?? [];
  if (groups.includes(gid)) return;
  writeJson(path.join(dir, MARKS_FILE), { marks: { ...marks, [sessionKey]: [...groups, gid] } });
}

export function clearMark(dir: string, sessionKey: string): void {
  const marks = readMarks(dir);
  if (!(sessionKey in marks)) return;
  delete marks[sessionKey];
  writeJson(path.join(dir, MARKS_FILE), { marks });
}
