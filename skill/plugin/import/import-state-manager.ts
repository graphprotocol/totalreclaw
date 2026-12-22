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
  estimated_total_facts: number;
  estimated_minutes: number;
  estimated_completion_iso: string;
  /** True once the user has confirmed the privacy disclosure. */
  disclosure_confirmed: boolean;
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

export function getImportStatePath(importId: string): string {
  return path.join(IMPORT_STATE_DIR, `${importId}.json`);
}

// ---------------------------------------------------------------------------
// Read / write
// ---------------------------------------------------------------------------

export function writeImportState(state: ImportState): void {
  fs.mkdirSync(IMPORT_STATE_DIR, { recursive: true });
  state.last_updated = new Date().toISOString();
  fs.writeFileSync(getImportStatePath(state.import_id), JSON.stringify(state, null, 2), 'utf-8');
}

export function readImportState(importId: string): ImportState | null {
  try {
    const raw = fs.readFileSync(getImportStatePath(importId), 'utf-8');
    return JSON.parse(raw) as ImportState;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// One running copy per import (#970)
// ---------------------------------------------------------------------------
// The claim is the file `<id>.claim.<n>` next to the state file. It holds the
// owner's process id; its modification time is the last refresh. Creating it
// with 'wx' lets exactly one process win each <n>.

const CLAIM_REFRESH_MS = 30_000;
const CLAIM_STALE_MS = 5 * 60_000;
const heldClaims = new Set<string>();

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
  release(): void;
}

function claimIsLive(file: string): boolean {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > CLAIM_STALE_MS) return false;
    const pid = Number(fs.readFileSync(file, 'utf-8').split(' ')[0]);
    // A restarted gateway can get its old process id back.
    if (pid === process.pid) return heldClaims.has(file);
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Claim an import. Null when a live copy of it already runs. */
export function claimImport(importId: string): ImportClaim | null {
  fs.mkdirSync(IMPORT_STATE_DIR, { recursive: true });
  const prefix = `${importId}.claim.`;
  const file = (n: number): string => path.join(IMPORT_STATE_DIR, `${prefix}${n}`);
  const numbers = (): number[] =>
    fs.readdirSync(IMPORT_STATE_DIR)
      .filter((f) => f.startsWith(prefix))
      .map((f) => Number(f.slice(prefix.length)))
      .sort((a, b) => a - b);
  const old = numbers();
  const last = old[old.length - 1] ?? 0;
  if (last && claimIsLive(file(last))) return null;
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
  try {
    fs.writeFileSync(mine, content, { flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw err;
  }
  for (const n of old) fs.rmSync(file(n), { force: true });
  heldClaims.add(mine);
  const timer = setInterval(() => {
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
    release: () => {
      clearInterval(timer);
      if (!isMine()) return;
      heldClaims.delete(mine);
      fs.rmSync(mine, { force: true });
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
        if (state.status === 'running' || state.status === 'pending') {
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
        states.push(JSON.parse(raw) as ImportState);
      } catch {
        // skip corrupted
      }
    }
    return states.sort((a, b) => b.started_at.localeCompare(a.started_at));
  } catch {
    return [];
  }
}
