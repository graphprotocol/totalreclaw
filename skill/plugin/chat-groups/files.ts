/**
 * The two files of the group rule, in the TotalReclaw folder, mode 0600.
 * `groups.json` (what is allowed) is written only by the owner's command.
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

/** The list under `key`. No file: empty. Anything else that is not a list throws. */
function readList(file: string, key: string): unknown[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const value = (JSON.parse(text) as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(value)) throw new Error(`no list "${key}"`);
  return value;
}

const cleanIds = (list: unknown[]): string[] =>
  list.filter((e): e is string => typeof e === 'string' && !!e.trim()).map((e) => e.trim().toLowerCase());

/** The allowed groups. `broken`: the file is there and cannot be read, so none is. */
export function readAllowed(dir: string): { allowed: Set<string>; broken: boolean } {
  try {
    return { allowed: new Set(cleanIds(readList(path.join(dir, GROUPS_FILE), 'allowed'))), broken: false };
  } catch {
    return { allowed: new Set(), broken: true };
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
 * Allow or block one group. Only the owner's command calls this. Throws when
 * another writer holds the lock, or when the file is broken (never overwritten).
 */
export function setAllowed(dir: string, gid: string, allow: boolean): void {
  const file = path.join(dir, GROUPS_FILE);
  const lock = `${file}.lock`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stale = fs.statSync(lock, { throwIfNoEntry: false });
  if (stale && Date.now() - stale.mtimeMs > STALE_LOCK_MS) fs.rmSync(lock, { force: true });
  fs.closeSync(fs.openSync(lock, 'wx', 0o600));
  try {
    const id = gid.trim().toLowerCase();
    const others = cleanIds(readList(file, 'allowed')).filter((e) => e !== id);
    writeJson(file, { allowed: allow ? [...others, id] : others });
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Groups that sent a message, in the order first seen. Empty when unreadable. */
export function seenGroups(dir: string): SeenGroup[] {
  try {
    return readList(path.join(dir, SEEN_FILE), 'seen')
      .filter((e): e is SeenGroup => typeof (e as SeenGroup | null)?.id === 'string')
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
    writeJson(path.join(dir, SEEN_FILE), { seen: old ? seen.map((e) => (e === old ? entry : e)) : [...seen, entry] });
  } catch {
    // The list is a help, never a reason to fail a turn.
  }
}
