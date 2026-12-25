// GENERATED from mcp/src/forget/ledger.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * The saved forgotten list (#934, spec 5.1): one sealed file per account,
 * shared by the MCP server, the OpenClaw plugin and Hermes on the same machine.
 * File access only, no network code.
 *
 * Every change goes into a list in memory first, which every read applies on
 * top of the file. One writer takes the lock, re-reads, applies, saves and
 * drops what it saved. What could not be saved is tried again at the next call
 * and at a normal exit.
 *
 * The lock is Node's own: Hermes uses `flock`, which Node does not have.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ForgottenList, readable, type ForgottenEntry } from './guard.js';

const ROLE = 'forget-ledger';
/** The same limit as Hermes: past it the oldest entries leave the list. */
const MAX_ENTRIES = 500;
const LOCK_STALE_MS = 10_000;
// The waits block the only thread: kept short.
const LOCK_TRIES = 5;
const LOCK_WAIT_MS = 10;
const SAVE_TRIES = 3;
const BUSY_PAUSE_MS = 5_000;
const REREAD_WAIT_MS = 20;
const RETRY_BLOCKED_MS = 5_000;
const NO_READ_WARNING =
  'TotalReclaw: the list of forgotten memories cannot be read. The facts in it are not checked.';
const NEWER_WARNING =
  'TotalReclaw: the list of forgotten memories is from a newer version. It is left in place, and the facts in it are not checked. Update TotalReclaw.';
const UNREADABLE_WARNING =
  'TotalReclaw: the list of forgotten memories does not open. It is set aside, and the facts in it are not checked.';

interface Saved extends ForgottenEntry {
  at: number;
}

export interface LocalFileCore {
  sealLocalFile(key: string, role: string, owner: string, plaintext: Uint8Array): Uint8Array;
  openLocalFile(key: string, role: string, owner: string, data: Uint8Array): Uint8Array;
  localFileVersion(data: Uint8Array): number | undefined;
}

/** Make a rename durable; not every system can sync a folder. */
function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // the file itself is synced
  }
}

/** What a forget answers about the saved list. */
export interface ForgetListState {
  /** False when something is not on the disk. */
  saved: boolean;
  /** Entries this forget pushed off the full list. */
  dropped: number;
  /** An older list was set aside and is not checked. */
  partly: boolean;
}

const NOT_SAVED = 'The list of forgotten memories could not be saved, so this memory can be saved again later. Tell the user.';

type ListReport = { list_saved?: false; list_dropped?: number; list_partly_unreadable?: true };

/** `ledgerNote`: core's sentence for a removal that is done but not listed. */
export function withListState<R extends { deleted?: boolean; complete?: boolean; reason?: string; user_note?: string; next_step?: string }>(
  report: R, state: ForgetListState, ledgerNote: (deleted: boolean) => string,
): R & ListReport {
  const out: R & ListReport = { ...report };
  const then = (text: string) => [out.next_step, text].filter(Boolean).join(' ');
  if (state.dropped > 0) {
    out.list_dropped = state.dropped;
    out.next_step = then(`The forget list is full: tell the user that the ${state.dropped} oldest `
      + 'forgotten memories can be saved again from a later conversation.');
  }
  if (!state.saved) {
    out.list_saved = false;
    if (out.complete) {
      out.complete = false;
      out.reason = 'ledger';
      out.user_note = ledgerNote(!!out.deleted);
    } else {
      out.user_note = [out.user_note, NOT_SAVED].filter(Boolean).join(' ');
    }
  } else if (state.partly) {
    out.list_partly_unreadable = true;
    out.next_step = then('An older list of forgotten memories cannot be read: tell the user that memories '
      + 'forgotten earlier can be saved again, and to forget such a memory again. Deleting the '
      + 'forget-ledger-*.unreadable-* file in the .totalreclaw folder ends this notice.');
  }
  return out;
}

/** Core refuses a whole list over one bad entry: keep it in a readable form. */
const clean = <E extends ForgottenEntry>(e: E): E => {
  const { embedding: _, ...rest } = e;
  return { ...rest, ...readable(e) } as E;
};
const usable = (e: Saved) => !!e && typeof e.id === 'string' && typeof e.text === 'string';

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

export class SharedForgottenList extends ForgottenList {
  readonly path: string;
  private readonly owner: string;
  private readonly key: string;
  /** Not saved yet: an entry, or `null` for a removal. */
  private changes = new Map<string, Saved | null>();
  private cache: { stamp: string; entries: Saved[] } = { stamp: '', entries: [] };
  private blocked = false;
  /** Top-level keys of the file that this code does not know (Hermes adds some). */
  private extra: Record<string, unknown> = {};
  private changedInMemory = 0;
  /** After a lock that stayed busy: no more waiting on it for a while. */
  private busyUntil = 0;
  private warned = false;
  private setAsideHere = false;
  private tried = '';
  private retryAt = 0;
  /** Entries this process's saves took off the full list. */
  dropped = 0;

  /** `core` is passed in: the two hosts load it differently. */
  constructor(dir: string, eoa: string, encryptionKey: Buffer, private readonly core: () => LocalFileCore) {
    super();
    this.owner = eoa.toLowerCase();
    this.key = encryptionKey.toString('hex');
    this.path = join(dir, `forget-ledger-${this.owner}.sealed`);
    // Hermes before 2.9 wrote this one. It is not read here; a newer Hermes merges it.
    const old = join(dir, `forgotten-${this.owner}.enc`);
    if (existsSync(old)) {
      console.warn(`TotalReclaw: ${old} is an old list of forgotten memories and is not checked. Run a current Hermes once to merge it.`);
    }
  }

  private stamp(path = this.path): string {
    try {
      const s = statSync(path);
      return `${s.mtimeMs}:${s.size}:${s.ino}`;
    } catch (err) {
      if (missing(err)) return '-';
      throw err;
    }
  }

  /** The file's entries. A file that does not open is set aside, never overwritten. */
  private stored(): Saved[] {
    let data: Buffer;
    try {
      const stamp = this.stamp();
      if (stamp === this.cache.stamp && !this.blocked) return this.cache.entries;
      // A file that did not open is not read at every call: the wait blocks the gateway.
      if (this.blocked && stamp === this.tried && Date.now() < this.retryAt) return this.cache.entries;
      this.tried = stamp;
      this.retryAt = Date.now() + RETRY_BLOCKED_MS;
      if (stamp === '-') {
        this.blocked = false;
        this.cache = { stamp, entries: [] };
        this.extra = {};
        return [];
      }
      data = readFileSync(this.path);
      let doc = this.parse(data);
      if (!doc && !this.newer(data)) {
        // Perhaps read while it was being written: once more, a moment later.
        sleep(REREAD_WAIT_MS);
        data = readFileSync(this.path);
        doc = this.parse(data);
      }
      if (!doc) {
        if (!this.warned) console.warn(this.newer(data) ? NEWER_WARNING : UNREADABLE_WARNING);
        this.warned = true;
        this.setAside(data);
        return this.cache.entries;
      }
      this.blocked = false;
      this.warned = false;
      const { v: _v, entries, ...extra } = doc;
      this.extra = extra;
      this.cache = { stamp, entries: entries!.filter(usable).map(clean) };
      return this.cache.entries;
    } catch {
      if (!this.warned) console.warn(NO_READ_WARNING);
      this.warned = true;
      this.blocked = true;
      return this.cache.entries;
    }
  }

  private parse(data: Buffer): { v?: number; entries?: Saved[] } | null {
    try {
      const plain = this.core().openLocalFile(this.key, ROLE, this.owner, data);
      const doc = JSON.parse(Buffer.from(plain).toString('utf8')) as { v?: number; entries?: Saved[] };
      return doc.v === 1 && Array.isArray(doc.entries) ? doc : null;
    } catch {
      return null;
    }
  }

  /** A newer version's file, or a core that cannot read it. */
  private newer(data: Buffer): boolean {
    if (typeof this.core().openLocalFile !== 'function') return true;
    try {
      return (this.core().localFileVersion(data) ?? 0) > 1;
    } catch {
      return false;
    }
  }

  private setAside(data: Buffer): void {
    if (this.newer(data)) { // leave it in place
      this.blocked = true;
      return;
    }
    const aside = `${this.path}.unreadable-${createHash('sha256').update(data).digest('hex').slice(0, 12)}`;
    // Replaced meanwhile: the new file is read at the next call.
    if (!this.fileBytes()?.equals(data)) return;
    chmodSync(this.path, 0o600);
    renameSync(this.path, aside);
    this.setAsideHere = true;
    this.blocked = false;
    this.extra = {};
    this.cache = { stamp: '-', entries: [] };
  }

  private fileBytes(): Buffer | null {
    try {
      return readFileSync(this.path);
    } catch (err) {
      if (missing(err)) return null;
      throw err;
    }
  }

  private view(): Saved[] {
    const stored = this.stored();
    if (this.changes.size === 0) return stored;
    const added = [...this.changes.values()].filter((e): e is Saved => e !== null);
    return [...stored.filter((e) => !this.changes.has(e.id)), ...added];
  }

  private lock(): (() => void) | null {
    const path = `${this.path}.node-lock`;
    const tries = Date.now() < this.busyUntil ? 1 : LOCK_TRIES;
    for (let i = 0; i < tries; i++) {
      try {
        closeSync(openSync(path, 'wx', 0o600));
        return () => unlinkSync(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
        try {
          if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) unlinkSync(path);
          else sleep(LOCK_WAIT_MS);
        } catch {
          // released meanwhile
        }
      }
    }
    this.busyUntil = Date.now() + BUSY_PAUSE_MS;
    return null;
  }

  /** Save what is waiting. False when something still is. */
  flush(): boolean {
    if (this.changes.size === 0) return true;
    let release: (() => void) | null = null;
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      release = this.lock();
      if (!release) return false;
      // Hermes does not take this lock: if the file changed since it was read,
      // read and merge again. A save in the instant before the rename is lost.
      for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
        const included = [...this.changes];
        this.cache.stamp = '';
        const seen = this.fileBytes();
        const entries = this.view();
        if (this.blocked) return false;
        const kept = entries.slice(-MAX_ENTRIES);
        const sealed = this.core().sealLocalFile(
          this.key, ROLE, this.owner, Buffer.from(JSON.stringify({ v: 1, ...this.extra, entries: kept }), 'utf8'),
        );
        const tmp = `${this.path}.${randomBytes(8).toString('hex')}.tmp`;
        try {
          // On the disk before the rename: a power loss must not leave an empty list.
          const fd = openSync(tmp, 'w', 0o600);
          try {
            writeFileSync(fd, sealed);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
        } catch (err) {
          unlinkSync(tmp);
          throw err;
        }
        // Taken before the rename: a file that replaces ours is then seen.
        const stamp = this.stamp(tmp);
        // `view` sets an unreadable file aside, which leaves no file.
        const now = this.fileBytes();
        if (now !== null && (seen === null || !now.equals(seen))) {
          unlinkSync(tmp);
          continue;
        }
        renameSync(tmp, this.path);
        syncDir(dirname(this.path));
        this.warned = false;
        this.dropped += entries.length - kept.length;
        this.cache = { stamp, entries: kept };
        for (const [id, change] of included) {
          if (this.changes.get(id) === change) this.changes.delete(id);
        }
        return this.changes.size === 0;
      }
      return false;
    } catch {
      return false;
    } finally {
      try {
        release?.();
      } catch {
        // taken over as stale
      }
    }
  }

  get unsaved(): boolean {
    return this.changes.size > 0;
  }

  /** True when the list in use now cannot be read, so it is not written either. */
  get blockedNow(): boolean {
    this.stored();
    return this.blocked;
  }

  /** As `blockedNow`, or this process set the list aside: saves say so. */
  get cannotRead(): boolean {
    return this.blockedNow || this.setAsideHere;
  }

  /** True when some forgotten facts cannot be read from disk, also older ones. */
  get unreadable(): boolean {
    this.stored();
    if (this.blocked) return true;
    try {
      const prefix = `${basename(this.path)}.unreadable-`;
      return readdirSync(dirname(this.path)).some((n) => n.startsWith(prefix));
    } catch (err) {
      return !missing(err);
    }
  }

  /** When the list last changed, in ms: the file, or a change not saved yet. */
  get changedAt(): number {
    const unsaved = this.changes.size > 0 ? this.changedInMemory : 0;
    try {
      return Math.max(statSync(this.path).mtimeMs, unsaved);
    } catch {
      return unsaved;
    }
  }

  override add(entry: ForgottenEntry): boolean {
    if (this.get(entry.id)) return false;
    this.changes.set(entry.id, clean({
      id: entry.id,
      text: entry.text,
      ...(entry.embedding?.length ? { embedding: entry.embedding } : {}),
      at: Math.floor(Date.now() / 1000),
    }));
    this.changedInMemory = Date.now();
    this.flush();
    return true;
  }

  override get(id: string): ForgottenEntry | undefined {
    return this.entries().find((e) => e.id === id);
  }

  override askedAbout(ids: readonly string[]): void {
    const at = Math.floor(Date.now() / 1000);
    for (const entry of this.entries()) {
      if (ids.includes(entry.id)) this.changes.set(entry.id, clean({ ...entry, at } as Saved));
    }
    if (this.changes.size === 0) return;
    this.changedInMemory = Date.now();
    this.flush();
  }

  override remove(id: string): void {
    if (!this.get(id)) return;
    this.changes.set(id, null);
    this.changedInMemory = Date.now();
    this.flush();
  }

  override entries(): ForgottenEntry[] {
    this.flush();
    return [...this.view()];
  }

  override get size(): number {
    return this.entries().length;
  }

  /** Never used on the file: a forgotten fact leaves it only by id. */
  override clear(): void {
    this.changes.clear();
  }
}

const open = new Map<string, SharedForgottenList>();

/** The process's list for one account; saved again at a normal exit. */
export function sharedForgottenList(
  dir: string, eoa: string, encryptionKey: Buffer, core: () => LocalFileCore,
): SharedForgottenList {
  const key = `${dir}\n${eoa.toLowerCase()}`;
  let list = open.get(key);
  if (!list) {
    list = new SharedForgottenList(dir, eoa, encryptionKey, core);
    if (open.size === 0) process.on('exit', () => open.forEach((l) => l.flush()));
    open.set(key, list);
  }
  return list;
}
