/**
 * import-state-manager — persists import progress to ~/.totalreclaw/import-state/
 *
 * Intentionally kept free of any outbound-request tokens or network imports so
 * the OpenClaw exfiltration scanner does not flag it. Do not add network-call
 * or remote-request imports here.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ImportStatus = 'pending' | 'running' | 'completed' | 'failed' | 'aborted';

export interface ImportState {
  import_id: string;
  source: string;
  status: ImportStatus;
  started_at: string;
  last_updated: string;
  /** Total conversation chunks (0 for pre-structured sources). */
  total_chunks: number;
  total_messages: number;
  /** Batches processed so far. */
  batch_done: number;
  /** Total batches estimated at start. */
  batch_total: number;
  facts_stored: number;
  facts_extracted: number;
  dups_skipped: number;
  errors: string[];
  file_path?: string;
  /** A short hash of the conversations read: a resume takes no other file. */
  file_hash?: string;
  /** Chunks (from 0) that no model has read yet. A resume reads these only. */
  unread_chunks?: number[];
  /** Per chunk not read to its end: how many of its messages are stored. */
  part_offsets?: Record<string, number>;
  /** Texts that the sensitive-data check kept out of the vault. */
  sensitive_left_out?: number;
  estimated_total_facts: number;
  estimated_minutes: number;
  estimated_completion_iso: string;
  /** True once the user has confirmed the privacy disclosure. */
  disclosure_confirmed: boolean;
  /** Where the model was when the user said yes; another one asks again. */
  provider_host?: string;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export let IMPORT_STATE_DIR = path.join(os.homedir(), '.totalreclaw', 'import-state');
const STALE_THRESHOLD_MS = 60 * 60 * 1000; // 1 hour

/** Only call from tests. Redirects state I/O to a temp directory. */
export function setImportStateDirForTests(dir: string): void {
  IMPORT_STATE_DIR = dir;
}

/** Letters, digits, `_` and `-`. */
export function isPlainImportId(importId: unknown): importId is string {
  return typeof importId === 'string' && /^[A-Za-z0-9_-]+$/.test(importId);
}

/** Throws for an id that is not plain. */
export function getImportStatePath(importId: string): string {
  if (!isPlainImportId(importId)) throw new Error('Invalid import id.');
  return path.join(IMPORT_STATE_DIR, `${importId}.json`);
}

function ensureStateDir(): void {
  fs.mkdirSync(IMPORT_STATE_DIR, { recursive: true, mode: 0o700 });
  // A folder from an older version can be open to other users.
  try {
    if (fs.statSync(IMPORT_STATE_DIR).mode & 0o077) fs.chmodSync(IMPORT_STATE_DIR, 0o700);
  } catch {
    // Not ours to change. Writing still works, or fails on its own.
  }
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

export function writeImportState(state: ImportState): void {
  ensureStateDir();
  state.last_updated = new Date().toISOString();
  // Temporary file and rename: a crash never leaves half a file.
  const target = getImportStatePath(state.import_id);
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  try {
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readImportState(importId: string): ImportState | null {
  try {
    const raw = fs.readFileSync(getImportStatePath(importId), 'utf-8');
    const state = JSON.parse(raw) as ImportState | null;
    // A record that carries another id is not this import.
    return state?.import_id === importId ? state : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// One running copy per import (#970)
// ---------------------------------------------------------------------------
// The claim is the file `<id>.claim.<n>` next to the state file. It holds the
// owner's process id; its modification time is the last refresh. It is written
// under another name and then hard linked, so exactly one process wins each <n>
// and nobody reads a half-written claim.

const CLAIM_REFRESH_MS = 30_000;
const CLAIM_STALE_MS = 5 * 60_000;
/** An import that has not moved for this long is no longer refreshed. */
const CLAIM_IDLE_MS = 60 * 60_000;
/** A claim without hard links is empty for a moment after it appears. */
const CLAIM_WRITING_MS = 10_000;
/** Claim file to the content this process wrote in it. */
const heldClaims = new Map<string, string>();

/** The import file as another process (the gateway) can find it. */
export function absoluteImportPath(filePath: string | undefined): string | undefined {
  return filePath ? path.resolve(filePath.replace(/^~/, os.homedir())) : undefined;
}

/** True when an import cannot be resumed because its file is no longer there. */
export function importFileGone(state: ImportState): boolean {
  return !!state.file_path && !fs.existsSync(state.file_path);
}

export interface ImportClaim {
  /** False once another process has taken the import over. */
  stillMine(): boolean;
  /** The import moved. */
  progress(): void;
  release(): void;
}

/** 'gone' when the file was removed while we read it. */
function claimState(file: string): 'live' | 'dead' | 'gone' {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age > CLAIM_STALE_MS) return 'dead';
    const content = fs.readFileSync(file, 'utf-8');
    if (content === '' && age < CLAIM_WRITING_MS) return 'live';
    const pid = Number(content.split(' ')[0]);
    if (!Number.isInteger(pid) || pid <= 0) return 'dead';
    // A restarted gateway can get its old process id back.
    if (pid === process.pid) return heldClaims.has(file) ? 'live' : 'dead';
    process.kill(pid, 0);
    return 'live';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'gone';
    return code === 'EPERM' ? 'live' : 'dead';
  }
}

/** False when the claim file exists already. */
function createClaim(file: string, content: string): boolean {
  const tmp = path.join(IMPORT_STATE_DIR, `${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
  try {
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EACCES'].includes(code)) throw err;
      // A file system without hard links.
      fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The claim of an import of our own export file. */
const OWN_EXPORT_IMPORT = 'own-export';

/** The ids of the imports that a live process runs now. */
function liveImports(): string[] {
  ensureStateDir();
  return fs.readdirSync(IMPORT_STATE_DIR)
    .filter((f) => /\.claim\.\d+$/.test(f) && claimState(path.join(IMPORT_STATE_DIR, f)) === 'live')
    .map((f) => f.slice(0, f.lastIndexOf('.claim.')));
}

/**
 * The claim of an own-export import, or null while any import runs. Ours first,
 * then a look at the others: an import that starts in between sees ours.
 */
export function claimOwnImport(): ImportClaim | null {
  const claim = claimImport(OWN_EXPORT_IMPORT);
  if (claim && liveImports().some((id) => id !== OWN_EXPORT_IMPORT)) {
    claim.release();
    return null;
  }
  return claim;
}

/** True while an own-export import writes: a chat import asks after its own claim. */
export function ownImportRuns(): boolean {
  return liveImports().includes(OWN_EXPORT_IMPORT);
}

/** Claim an import. Null when a live copy of it already runs. */
export function claimImport(importId: string): ImportClaim | null {
  getImportStatePath(importId); // plain ids only
  ensureStateDir();
  const prefix = `${importId}.claim.`;
  const file = (n: number): string => path.join(IMPORT_STATE_DIR, `${prefix}${n}`);
  const numbers = (): number[] =>
    fs.readdirSync(IMPORT_STATE_DIR)
      .filter((f) => f.startsWith(prefix))
      .map((f) => Number(f.slice(prefix.length)))
      .sort((a, b) => a - b);
  const read = (n: number): string | null => {
    try {
      return fs.readFileSync(file(n), 'utf-8');
    } catch {
      return null;
    }
  };
  let old = numbers();
  let last = old[old.length - 1] ?? 0;
  // The newest claim can be released while we read it: list again.
  let seen: string | null = null;
  for (let tries = 0; last; tries++) {
    seen = read(last);
    const state = claimState(file(last));
    if (state === 'live') return null;
    if (state === 'dead') break;
    if (tries === 10) return null;
    old = numbers();
    last = old[old.length - 1] ?? 0;
  }
  const next = last + 1;
  const mine = file(next);
  // Numbers start again after a release, so the content says whose claim it is.
  const content = `${process.pid} ${crypto.randomUUID()}`;
  const isMine = (): boolean => {
    try {
      return fs.readFileSync(mine, 'utf-8') === content;
    } catch {
      return false;
    }
  };
  if (!createClaim(mine, content)) return null;
  // Only the dead claim that we saw is taken over. If it changed meanwhile,
  // another copy was here: give ours up.
  if (last && (read(last) !== seen || claimState(file(last)) !== 'dead')) {
    fs.rmSync(mine, { force: true });
    return null;
  }
  for (const n of old) fs.rmSync(file(n), { force: true });
  heldClaims.set(mine, content);
  let movedAt = Date.now();
  const timer = setInterval(() => {
    if (!isMine()) {
      clearInterval(timer);
      return;
    }
    // A hung import must become stale.
    if (Date.now() - movedAt > CLAIM_IDLE_MS) return;
    try {
      const now = new Date();
      fs.utimesSync(mine, now, now);
    } catch {
      // Gone: stillMine() reports it.
    }
  }, CLAIM_REFRESH_MS);
  timer.unref?.();
  return {
    stillMine: () => {
      const all = numbers();
      return all[all.length - 1] === next && isMine();
    },
    progress: () => {
      movedAt = Date.now();
    },
    release: () => {
      clearInterval(timer);
      const ours = isMine();
      // The path can hold a newer claim of this process by now.
      if (heldClaims.get(mine) === content) heldClaims.delete(mine);
      if (ours) fs.rmSync(mine, { force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Freshness
// ---------------------------------------------------------------------------

export function isImportStale(state: ImportState): boolean {
  const lastUpdated = new Date(state.last_updated).getTime();
  return Date.now() - lastUpdated > STALE_THRESHOLD_MS;
}

// ---------------------------------------------------------------------------
// Most-recent active import
// ---------------------------------------------------------------------------

/**
 * Returns the most recently started import whose status is running/pending,
 * or null if none found.
 */
export function readMostRecentActiveImport(): ImportState | null {
  try {
    const files = fs.readdirSync(IMPORT_STATE_DIR).filter((f) => f.endsWith('.json'));
    let mostRecent: ImportState | null = null;
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(IMPORT_STATE_DIR, file), 'utf-8');
        const state = JSON.parse(raw) as ImportState;
        if (isPlainImportId(state.import_id) && (state.status === 'running' || state.status === 'pending')) {
          if (!mostRecent || state.started_at > mostRecent.started_at) {
            mostRecent = state;
          }
        }
      } catch {
        // skip corrupted files
      }
    }
    return mostRecent;
  } catch {
    return null;
  }
}

/**
 * Returns all import states sorted newest-first, regardless of status.
 * Used for resume and audit.
 */
export function listAllImportStates(): ImportState[] {
  try {
    const files = fs.readdirSync(IMPORT_STATE_DIR).filter((f) => f.endsWith('.json'));
    const states: ImportState[] = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(IMPORT_STATE_DIR, file), 'utf-8');
        const state = JSON.parse(raw) as ImportState;
        if (isPlainImportId(state.import_id)) states.push(state);
      } catch {
        // skip corrupted
      }
    }
    return states.sort((a, b) => b.started_at.localeCompare(a.started_at));
  } catch {
    return [];
  }
}
