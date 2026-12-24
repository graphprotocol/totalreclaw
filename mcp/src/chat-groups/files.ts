// GENERATED from skill/plugin/chat-groups/files.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * The two files of the group rule, in the TotalReclaw folder, mode 0600.
 * `groups.json` (what is allowed: groups, scheduled jobs) is written only by the
 * owner's command.
 * `groups-seen.json` (what the owner can pick from) decides nothing.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';

import { normalizeId } from './decide.js';
import type { Range } from './closed.js';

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
  /** The number the owner types. It stays with the group and is not used again. */
  n?: number;
}

/** A group's name is shown as one short line, without markup or links. */
export function cleanName(name: unknown): string {
  return String(name ?? '')
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*|www\.\S*/gi, ' ')
    .replace(/[<>[\]()`*_~|#"\\{}@/]/g, ' ')
    // A dot between words would make a link in a chat app.
    .replace(/\.(?=\S)/g, '. ')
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
  list.filter((e): e is string => typeof e === 'string' && !!e.trim()).map(normalizeId);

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

const isOld = (file: string): boolean => {
  const found = fs.statSync(file, { throwIfNoEntry: false });
  return !!found && Date.now() - found.mtimeMs > STALE_LOCK_MS;
};

/** Run `work` while holding the lock of `file`. Throws when another writer has it. */
function withLock<T>(file: string, work: () => T): T {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (isOld(lock)) {
    // Two programs may see the same old lock. Only the one that makes the guard
    // file may remove it, and it looks at the lock again first.
    const guard = `${lock}.take`;
    if (isOld(guard)) fs.rmSync(guard, { force: true });
    fs.closeSync(fs.openSync(guard, 'wx', 0o600));
    try {
      if (isOld(lock)) fs.rmSync(lock, { force: true });
    } finally {
      fs.rmSync(guard, { force: true });
    }
  }
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  try {
    return work();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/**
 * Change `groups.json` under a lock. Only the owner's command gets here. Throws
 * when another writer holds the lock, or when the file is broken (never
 * overwritten). `since`: when each group was allowed; `jobsSince`: jobs.
 */
function change(dir: string, edit: (now: { allowed: string[]; jobs: boolean }) => void): void {
  const file = path.join(dir, GROUPS_FILE);
  withLock(file, () => {
    const { data, list } = readFile(file, 'allowed');
    const next = { allowed: cleanIds(list), jobs: data.jobs === true };
    const before = new Set(next.allowed);
    const known = isRecord(data.since) ? (data.since as Record<string, number>) : {};
    const old = mtime(file);
    edit(next);
    const since: Record<string, number> = {};
    for (const gid of next.allowed) since[gid] = known[gid] ?? (before.has(gid) ? old : Date.now());
    const jobsSince = !next.jobs
      ? undefined
      : data.jobs !== true ? Date.now() : typeof data.jobsSince === 'number' ? data.jobsSince : old;
    // Fields this version does not know stay.
    writeJson(file, { ...data, ...next, since, jobsSince });
  });
}

const mtime = (file: string): number => Math.ceil(fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());

/**
 * Since when `gid` is allowed. Not saved (an edit by hand): since the last
 * change of the file, which is not earlier.
 */
export function allowedSince(dir: string, gid: string): number {
  const file = path.join(dir, GROUPS_FILE);
  try {
    const at = (readFile(file, 'allowed').data.since as Record<string, unknown> | undefined)?.[gid];
    return typeof at === 'number' ? at : mtime(file);
  } catch {
    return Date.now();
  }
}

/** Since when jobs are allowed; by the same rule as for a group. */
export function jobsAllowedSince(dir: string): number {
  const file = path.join(dir, GROUPS_FILE);
  try {
    const at = readFile(file, 'allowed').data.jobsSince;
    return typeof at === 'number' ? at : mtime(file);
  } catch {
    return Date.now();
  }
}

/** Allow or block one group. */
export function setAllowed(dir: string, gid: string, allow: boolean): void {
  const id = normalizeId(gid);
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

/** The list file as this version and others wrote it. */
function readSeen(file: string): { data: Record<string, unknown>; seen: SeenGroup[] } {
  let found: ReturnType<typeof readFile>;
  try {
    found = readFile(file, 'seen');
  } catch (err) {
    // A file that cannot be read as a list is kept aside and a new list starts.
    // Anything else (no permission, a folder) is not ours to move.
    if ((err as NodeJS.ErrnoException).code) throw err;
    fs.renameSync(file, `${file}.broken-${Date.now()}`);
    found = { data: {}, list: [] };
  }
  return {
    data: found.data,
    seen: found.list.filter((e): e is SeenGroup => typeof (e as SeenGroup | null)?.id === 'string'),
  };
}

/** Write the list; an entry without a number gets the next free one. */
function writeSeen(file: string, data: Record<string, unknown>, seen: SeenGroup[]): SeenGroup[] {
  let next = Math.max(Number(data.next) || 1, ...seen.map((e) => (Number(e.n) || 0) + 1));
  const numbered = seen.map((e) => (e.n ? e : { ...e, n: next++ }));
  writeJson(file, { ...data, seen: numbered, next });
  return numbered;
}

/** Run `work` on the list file while holding its lock. */
function withSeen<T>(dir: string, work: (file: string, data: Record<string, unknown>, seen: SeenGroup[]) => T): T {
  const file = path.join(dir, SEEN_FILE);
  return withLock(file, () => {
    const { data, seen } = readSeen(file);
    return work(file, data, seen);
  });
}

/** Groups that sent a message. Empty when unreadable. */
export function seenGroups(dir: string): SeenGroup[] {
  try {
    return readFile(path.join(dir, SEEN_FILE), 'seen')
      .list.filter((e): e is SeenGroup => typeof (e as SeenGroup | null)?.id === 'string')
      .slice(0, MAX_SEEN);
  } catch {
    return [];
  }
}

/** The owner's list, every entry with its number. Throws when it cannot be read. */
export function listSeen(dir: string): SeenGroup[] {
  return withSeen(dir, (file, data, seen) =>
    seen.some((e) => !e.n) ? writeSeen(file, data, seen) : seen,
  ).slice(0, MAX_SEEN);
}

/** Take a group off the list. Its number is not used again. */
export function removeSeen(dir: string, gid: string): void {
  const id = normalizeId(gid);
  withSeen(dir, (file, data, seen) => {
    const next = Math.max(Number(data.next) || 1, ...seen.map((e) => (Number(e.n) || 0) + 1));
    writeSeen(file, { ...data, next }, seen.filter((e) => normalizeId(e.id) !== id));
  });
}

/** How often the notice is put into a turn without an answer that carries it. */
const NOTICE_TRIES = 3;

/** Was the owner told about the rule, or asked often enough? Also by another client. */
export function noticeGiven(dir: string): boolean {
  try {
    const { data } = readFile(path.join(dir, SEEN_FILE), 'seen');
    return !!data.notice || Number(data.notice_tries) >= NOTICE_TRIES;
  } catch {
    return false;
  }
}

/** Count one turn that asks for the notice. False: it cannot be counted, so do not ask. */
export function countNoticeTry(dir: string): boolean {
  try {
    withSeen(dir, (file, data, seen) => {
      writeSeen(file, { ...data, notice_tries: (Number(data.notice_tries) || 0) + 1 }, seen);
    });
    return true;
  } catch {
    return false;
  }
}

export function setNoticeGiven(dir: string, now = new Date()): void {
  withSeen(dir, (file, data, seen) => {
    writeSeen(file, { ...data, notice: now.toISOString().slice(0, 10) }, seen);
  });
}

/**
 * Note a message from a group, for the owner's list. A full list takes no new
 * group, so that the groups already there stay. Never throws.
 *
 * Both clients write this file: unknown fields stay (`notice`), and every entry
 * keeps its number `n`; `next` is the next free one.
 */
export function noteSeen(dir: string, gid: string | undefined, name?: unknown, now = new Date()): void {
  if (!gid || gid.length > MAX_ID) return;
  const id = normalizeId(gid);
  try {
    withSeen(dir, (file, data, seen) => {
      const at = seen.findIndex((e) => normalizeId(e.id) === id);
      if (at < 0 && seen.length >= MAX_SEEN) return;
      const old = seen[at];
      const date = now.toISOString().slice(0, 10);
      const entry: SeenGroup = { ...old, id, name: cleanName(name) || old?.name || '', first: old?.first ?? date, date };
      if (old && old.name === entry.name && old.date === date && old.n) return;
      writeSeen(file, data, at < 0 ? [...seen, entry] : seen.map((e, i) => (i === at ? entry : e)));
    });
  } catch {
    // The list is a help, never a reason to fail a turn.
  }
}

export const MARKS_FILE = 'groups-marks.json';

interface Marks {
  /** Sessions that a group message reached since their last reset, with the groups. */
  marks: Record<string, string[]>;
  /** Per session: what was said without memory, never read again. */
  closed?: Record<string, Range[]>;
  /** Nothing up to then is read in any session. */
  before?: number;
  /** When the plugin's gate first started. */
  gateSince?: number;
  /** When a reader of session files first started with the rule. */
  readerSince?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A change of the marks file. The callers look without the lock first, take it
 * only to write, and look again inside it. The plugin and the MCP reader both
 * make changes, and each takes milliseconds: a lock that is held is waited for, one second at most.
 */
function withMarks<T>(dir: string, work: () => T): T {
  const file = path.join(dir, MARKS_FILE);
  for (const end = Date.now() + 1000; ; ) {
    try {
      return withLock(file, work);
    } catch (err) {
      const held = (err as NodeJS.ErrnoException).code === 'EEXIST';
      if (!held || Date.now() > end) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** No file: empty. A file that cannot be read throws, so memory is off. */
function readMarksFile(dir: string): Marks {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, MARKS_FILE), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { marks: {} };
    throw err;
  }
  const data = JSON.parse(text) as Marks;
  if (!isRecord(data?.marks) || (data.closed !== undefined && !isRecord(data.closed))) throw new Error('no marks');
  return data;
}

/**
 * A marks file that is there but holds no marks is moved aside, and a new one
 * starts that lets nothing from before now be read. True when that was done.
 * Throws when the file cannot be read or written at all.
 */
export function replaceBrokenMarks(dir: string): boolean {
  try {
    readMarksFile(dir);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw err;
  }
  return withMarks(dir, () => replaceBrokenMarksHeld(dir));
}

function replaceBrokenMarksHeld(dir: string): boolean {
  const file = path.join(dir, MARKS_FILE);
  try {
    readMarksFile(dir);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code) throw err;
    // A copy first: there is no moment without a marks file, also on a full disk.
    fs.copyFileSync(file, `${file}.broken`);
    writeJson(file, { marks: {}, before: Date.now() });
    return true;
  }
}

export const readMarks = (dir: string): Record<string, string[]> => readMarksFile(dir).marks;

/**
 * The first start of the plugin's gate: what was said before it is not known,
 * so it is not read. `gateSince` records that start; the file alone does not,
 * because another reader can create it. True when it was recorded now.
 */
export function startMarks(dir: string): boolean {
  if (typeof readMarksFile(dir).gateSince === 'number') return false;
  return withMarks(dir, () => startMarksHeld(dir));
}

function startMarksHeld(dir: string): boolean {
  const data = readMarksFile(dir);
  if (typeof data.gateSince === 'number') return false;
  const now = Date.now();
  writeJson(path.join(dir, MARKS_FILE), { ...data, gateSince: now, before: Math.max(data.before ?? 0, now) });
  return true;
}

/**
 * The first start of a reader of session files (the MCP server): what was said
 * before it is not read. It has its own field, because the plugin's gate records
 * its own first start, which can be later. True when it was recorded now.
 */
export function startReaderMarks(dir: string): boolean {
  const seen = readMarksFile(dir);
  if (typeof seen.readerSince === 'number' || typeof seen.gateSince === 'number') return false;
  return withMarks(dir, () => startReaderMarksHeld(dir));
}

function startReaderMarksHeld(dir: string): boolean {
  const data = readMarksFile(dir);
  if (typeof data.readerSince === 'number' || typeof data.gateSince === 'number') return false;
  const now = Date.now();
  writeJson(path.join(dir, MARKS_FILE), { ...data, readerSince: now, before: Math.max(data.before ?? 0, now) });
  return true;
}

export function addMark(dir: string, sessionKey: string, gid: string): void {
  if (readMarksFile(dir).marks[sessionKey]?.includes(gid)) return;
  withMarks(dir, () => putMark(dir, sessionKey, gid));
}

function putMark(dir: string, sessionKey: string, gid: string): void {
  const data = readMarksFile(dir);
  const groups = data.marks[sessionKey] ?? [];
  if (groups.includes(gid)) return;
  writeJson(path.join(dir, MARKS_FILE), { ...data, marks: { ...data.marks, [sessionKey]: [...groups, gid] } });
}

export function readClosed(dir: string, sessionKey: string): { ranges: Range[]; before: number } {
  const data = readMarksFile(dir);
  return { ranges: data.closed?.[sessionKey] ?? [], before: data.before ?? 0 };
}

export function setClosed(dir: string, sessionKey: string, ranges: Range[]): void {
  withMarks(dir, () => {
    const data = readMarksFile(dir);
    writeJson(path.join(dir, MARKS_FILE), { ...data, closed: { ...data.closed, [sessionKey]: ranges } });
  });
}

/**
 * A reset: the next history of this session starts empty. A sub-agent keeps its
 * mark. What was closed stays closed: old text can still be read from files.
 */
export function clearMark(dir: string, sessionKey: string): void {
  if (!(sessionKey in readMarksFile(dir).marks)) return;
  withMarks(dir, () => {
    const data = readMarksFile(dir);
    if (!(sessionKey in data.marks)) return;
    delete data.marks[sessionKey];
    writeJson(path.join(dir, MARKS_FILE), data);
  });
}
