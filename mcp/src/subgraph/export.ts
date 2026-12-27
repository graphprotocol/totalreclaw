/**
 * `totalreclaw_export` on the managed service: every active memory of the
 * account, decrypted on this computer, as JSON or Markdown.
 *
 * A read that fails is an error, never a shorter file. Rows that cannot be
 * decrypted are counted and the answer says it is incomplete. The JSON format
 * is in docs/specs/totalreclaw/export-format.md; an import reads it.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { blobIsPinned, isDigestBlob, readBlobUnified, recallType } from '../claims-helper.js';
import { readAllPages, type VaultRow } from '../forget/sweep.js';
import { RECALL_DATA_NOTE, RECALL_DATA_SOURCE } from '../recall-format.js';
import { RelayReadBlocked } from './read-block.js';
import { TOMBSTONE_BLOB_HEX } from './recent-writes.js';
import { toPayloadId } from './fact-ids.js';

/** As Hermes: larger exports go to a file, so the host does not cut them. */
export const EXPORT_INLINE_MAX_BYTES = 20_000;
// Not `totalreclaw-export-`: Hermes removes files of that name, in the same folder, after a day.
const FILE_PREFIX = 'totalreclaw-memories-';
const UNFINISHED = /^totalreclaw-memories-.*\.tmp$/;
/** A younger unfinished file may still be in the writing by another process. */
const UNFINISHED_AGE_MS = 60 * 60 * 1000;

export type ExportFormat = 'json' | 'markdown';

export interface ExportedMemory {
  id: string;
  text: string;
  type: string;
  importance?: number;
  /** As Hermes writes it: `YYYY-MM-DD HH:MM:SS UTC`, or empty. */
  timestamp?: string;
  created_at?: string;
  source?: string;
  scope?: string;
  volatility?: string;
  reasoning?: string;
  entities?: Array<{ name: string; type: string; role?: string }>;
  pinned?: boolean;
  import_source?: string;
  session_id?: string;
  agent_name?: string;
  confidence?: number;
  /** The stored object, when it is not in the current format: nothing in it is lost. */
  stored?: Record<string, unknown>;
  expires_at?: string;
  /** Id of the older copy this memory replaced. Stored as `superseded_by`, which reads as the opposite. */
  replaces?: string;
  /** As stored. A session summary keeps much of its content here. */
  metadata?: Record<string, unknown>;
}

export interface ExportDeps {
  owner: string;
  readPage(afterId: string | null, size: number): Promise<VaultRow[]>;
  /** The newest active rows by block time, at most `size`. Throws. */
  readNewest(size: number): Promise<VaultRow[]>;
  /** Rows this process wrote; the index may not list them yet. */
  ownRows(): VaultRow[];
  /** Rows sent with no known outcome yet, or being sent. */
  pendingRows(): VaultRow[];
  /** Which of these ids the index knows, and whether each is active. Throws. */
  knownIds(ids: string[]): Promise<Map<string, boolean>>;
  /** Taken after the reads: true for a row that is forgotten or confirmed removed. */
  removed(): (id: string) => boolean;
  /** True when some of the forgotten list cannot be read. Asked after `settle`. */
  forgottenUnread(): boolean;
  /** Decrypt a hex blob. Throws. */
  decryptBlob(hex: string): string;
  stateDir: string;
  log?(line: string): void;
}

const NEWEST_ROWS = 1000;
/** For an index that cannot serve NEWEST_ROWS. */
const NEWEST_ROWS_RETRY = 100;

/** A removed row: empty, zeros, or the bytes pin, retype and forget write. */
const isStub = (hex: string): boolean => /^(0x)?0*$/i.test(hex) || hex.replace(/^0x/i, '') === TOMBSTONE_BLOB_HEX;
/** How far a block time can be behind this computer's clock and still count as "during the export". */
const CLOCK_MARGIN_S = 600;

function unixSeconds(row: VaultRow): number | null {
  const n = parseInt(row.createdAt ?? row.timestamp ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

function toMemory(id: string, blob: string, row: VaultRow): ExportedMemory {
  const doc = readBlobUnified(blob);
  let raw: Record<string, unknown> = {};
  try {
    raw = (JSON.parse(blob) ?? {}) as Record<string, unknown>;
  } catch {
    // A memory stored as plain text: it is exported as it is.
  }
  const nested = (raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, unknown>;
  const seconds = unixSeconds(row);
  const iso = seconds === null ? undefined : new Date(seconds * 1000).toISOString();
  const objects = (list: unknown[]) => list.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object');
  const entities = Array.isArray(raw.entities)
    ? (objects(raw.entities).filter((e) => typeof e.name === 'string') as ExportedMemory['entities'])
    : Array.isArray(raw.e)
      ? (objects(raw.e) as Array<{ n: string; tp: string; r?: string }>).filter((e) => typeof e.n === 'string').map((e) => ({
          name: e.n,
          type: e.tp,
          ...(e.r ? { role: e.r } : {}),
        }))
      : undefined;
  const memory: ExportedMemory = {
    id,
    text: doc.text,
    type: recallType(doc),
    importance: doc.importance,
    timestamp: iso ? `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC` : '',
    created_at: text(doc.v1?.created_at) ?? text(raw.ea) ?? iso,
    source: text(doc.v1 ? raw.source : nested.source),
    scope: text(doc.v1?.scope),
    volatility: text(doc.v1?.volatility),
    reasoning: text(doc.v1?.reasoning),
    entities: entities?.length ? entities : undefined,
    pinned: blobIsPinned(blob) || undefined,
    import_source: text(nested.import_source),
    session_id: text(nested.session_id),
    agent_name: text(raw.agent_name) ?? text(nested.agent_name),
    confidence: typeof raw.confidence === 'number' ? raw.confidence : undefined,
    expires_at: text(raw.expires_at),
    replaces: text(raw.superseded_by),
    metadata: Object.keys(nested).length > 0 ? nested : undefined,
    stored: !doc.v1 && Object.keys(raw).length > 0 && !Array.isArray(raw) ? raw : undefined,
  };
  return JSON.parse(JSON.stringify(memory)) as ExportedMemory;
}

interface Collected {
  memories: ExportedMemory[];
  unreadable: number;
  /** Changes made here whose new text is not in the export. */
  unconfirmed: number;
  /** Rows changed during the read, more than could be read again. */
  changed: boolean;
}

const blockTime = (row: VaultRow): number => parseInt(row.timestamp ?? row.createdAt ?? '', 10) || 0;

/** Every memory of the account, oldest first, and what could not be had. */
export async function collectMemories(deps: ExportDeps): Promise<Collected> {
  const idOf = (row: VaultRow): string => toPayloadId(deps.owner, row.id);
  const startedAt = Math.floor(Date.now() / 1000);
  let pages = 0;
  // To the first empty page: a relay may give fewer rows than asked for.
  const walked = await readAllPages(async (after, size) => {
    const page = await deps.readPage(after, size);
    if (page.length > 0) pages++;
    return page;
  }, deps.log, { untilEmpty: true });
  const read = new Set(walked.map(idOf));
  let changed = false;
  // Pages are read one after another. A memory replaced in between gets a new
  // id that can sort before the page already read, so the newest rows are read again.
  if (pages > 1) {
    let size = NEWEST_ROWS;
    let newest: VaultRow[];
    try {
      newest = await deps.readNewest(size);
    } catch (err) {
      // A paused account is not asked again.
      if (err instanceof RelayReadBlocked) throw err;
      size = NEWEST_ROWS_RETRY;
      newest = await deps.readNewest(size);
    }
    walked.push(...newest.filter((row) => !read.has(idOf(row))));
    changed = newest.length >= size && Math.min(...newest.map(blockTime)) > startedAt - CLOCK_MARGIN_S;
    for (const row of newest) read.add(idOf(row));
  }
  // Own writes the index did not return. One it knows as removed was removed by someone else.
  const own = deps.ownRows().filter((row) => !read.has(idOf(row)));
  if (own.length > 0) {
    const known = await deps.knownIds(own.map(idOf));
    walked.push(...own.filter((row) => known.get(idOf(row)) !== false));
    // A change confirmed during that wait: the old row is removed, so take the new one.
    const asked = new Set(own.map(idOf));
    walked.push(...deps.ownRows().filter((row) => !read.has(idOf(row)) && !asked.has(idOf(row))));
  }

  const removed = deps.removed();
  // One memory per payload id. On DataEdge V1 both id forms can come back: the bare row is the memory.
  const rows = new Map<string, VaultRow>();
  for (const row of walked) {
    const id = idOf(row);
    if (isStub(row.encryptedBlob) || removed(id)) continue;
    const have = rows.get(id);
    if (!have || (row.id === id && have.id !== id)) rows.set(id, row);
  }
  const memories: ExportedMemory[] = [];
  let unreadable = 0;
  for (const [id, row] of rows) {
    try {
      const blob = deps.decryptBlob(row.encryptedBlob);
      if (isDigestBlob(blob)) continue;
      const memory = toMemory(id, blob, row);
      if (memory.text) memories.push(memory);
      else unreadable++;
    } catch {
      unreadable++;
    }
  }
  memories.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id));
  const unconfirmed = deps.pendingRows()
    .filter((row) => !isStub(row.encryptedBlob) && !rows.has(idOf(row)) && !removed(idOf(row))).length;
  return { memories, unreadable, unconfirmed, changed };
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

const unreadableNote = (n: number): string =>
  `${n} memories could not be read and are NOT in this export. Try the export again.`;

function toMarkdown(memories: ExportedMemory[], warnings: string[]): string {
  const note = warnings.map((w) => `**${w}**\n\n`).join('');
  const lines = memories.map((m) => {
    const about = Object.entries(m)
      .filter(([key]) => !['id', 'text', 'type', 'replaces', 'entities', 'metadata', 'stored'].includes(key))
      .map(([key, value]) => `${key}: ${oneLine(String(value))}`);
    for (const [key, value] of Object.entries(m.metadata ?? {})) {
      if (['session_id', 'import_source', 'agent_name'].includes(key)) continue; // shown above
      about.push(`${key}: ${oneLine(typeof value === 'string' ? value : JSON.stringify(value))}`);
    }
    if (m.entities) about.push(`entities: ${m.entities.map((e) => oneLine(`${e.name} (${e.type})`)).join(', ')}`);
    return `- **[${m.type}]** ${oneLine(m.text)}\n  ${[`id: ${m.id}`, ...about].join(' | ')}`;
  });
  return `# TotalReclaw memories (${memories.length})\n\n${note}${lines.join('\n')}\n`;
}

// A session summary's `text` can be its title only, so it keeps its `metadata`.
const bare = (m: ExportedMemory): ExportedMemory => ({
  id: m.id,
  text: m.text,
  type: m.type,
  ...(m.type === 'summary' && m.metadata ? { metadata: m.metadata } : {}),
});

const SOURCES = new Set(['user', 'user-inferred', 'assistant', 'external', 'derived', 'unknown']);

function summarize(memories: ExportedMemory[]): Record<string, Record<string, number>> {
  const count = (key: 'type' | 'source'): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const m of memories) {
      // The stored value is free text; this summary is not marked as data everywhere.
      const value = m[key] ?? 'unknown';
      const name = key === 'type' || SOURCES.has(value) ? value : 'other';
      out[name] = (out[name] ?? 0) + 1;
    }
    return out;
  };
  return { by_type: count('type'), by_source: count('source') };
}

/** Removes what a stopped export left. Never a finished export; never fails the export. */
function removeUnfinished(dir: string, now: number): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!UNFINISHED.test(name)) continue;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs > UNFINISHED_AGE_MS) fs.unlinkSync(file);
    }
  } catch {
    // Best effort.
  }
}

/** Gives the written file its name. False when the name is taken (links included). */
function publish(tmp: string, file: string): boolean {
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return false;
    // A file system without hard links.
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    fs.renameSync(tmp, file);
    return true;
  }
  fs.unlinkSync(tmp);
  return true;
}

/**
 * Writes a new file only its owner can read, in `<stateDir>/exports`. The file
 * gets its name when it is whole. Never writes over a file or through a link,
 * and never removes a finished export: it can be the only copy.
 */
export function writeExportFile(stateDir: string, extension: 'json' | 'md', content: string, now = new Date()): string {
  const dir = path.join(stateDir, 'exports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('the exports folder is a link or a file');
  fs.chmodSync(dir, 0o700);
  removeUnfinished(dir, Date.now());
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const tmp = path.join(dir, `${FILE_PREFIX}${stamp}-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  // `wx` is O_EXCL: it fails on any name that exists, links included.
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let n = 1; n <= 100; n++) {
      const file = path.join(dir, `${FILE_PREFIX}${stamp}${n > 1 ? `-${n}` : ''}.${extension}`);
      if (publish(tmp, file)) return file;
    }
    throw new Error('no free file name');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The tool's answer. A failed read is thrown to the caller. */
export async function exportMemories(
  deps: ExportDeps,
  args: { format?: unknown; include_metadata?: unknown },
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const format: ExportFormat = args.format === 'markdown' ? 'markdown' : 'json';
  const answer = (body: Record<string, unknown>, isError = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
    ...(isError ? { isError: true } : {}),
  });

  const found = await collectMemories(deps);
  const { unreadable, unconfirmed, changed } = found;
  const memories = args.include_metadata === false ? found.memories.map(bare) : found.memories;
  const forgottenNote = deps.forgottenUnread()
    ? 'The list of forgotten memories cannot all be read, so this export may hold memories that were forgotten.'
    : undefined;
  const gaps = [
    ...(unreadable > 0 ? [unreadableNote(unreadable)] : []),
    ...(unconfirmed > 0
      ? [`${unconfirmed} changes made here are not confirmed yet, so their new text is NOT in this export. Export again later.`]
      : []),
    ...(changed ? ['The memories changed while they were read, so this export may miss some. Export again.'] : []),
  ];
  const warnings = [...gaps.map((g) => `Incomplete: ${g}`), ...(forgottenNote ? [forgottenNote] : [])];
  const counts = {
    ...(unreadable > 0 ? { unreadable } : {}),
    ...(unconfirmed > 0 ? { unconfirmed } : {}),
    ...(changed ? { changed_during_export: true } : {}),
  };
  const missing: Record<string, unknown> = gaps.length > 0
    ? { incomplete: true, ...counts, incomplete_note: `${gaps.join(' ')} Tell the user.` }
    : {};
  if (memories.length === 0) {
    if (gaps.length > 0) {
      const error = unreadable > 0
        ? `None of the ${unreadable} memories could be read, so nothing was exported.`
        : 'Nothing was exported.';
      return answer({ error, ...missing }, true);
    }
    return answer({ count: 0, message: 'There are no memories to export.' });
  }

  const checked = forgottenNote ? { forgotten_check: forgottenNote } : {};
  const body = format === 'json' ? { facts: memories } : { markdown: toMarkdown(memories, warnings) };
  const inline = Buffer.byteLength(JSON.stringify(body), 'utf8') <= EXPORT_INLINE_MAX_BYTES;
  const head = { source: RECALL_DATA_SOURCE, note: RECALL_DATA_NOTE, ...missing, ...checked, count: memories.length, format };

  // Always a file, also for a small vault: the user needs something to keep.
  const content = format === 'json'
    ? JSON.stringify({
        format: 'totalreclaw-export',
        version: 1,
        exported_at: new Date().toISOString(),
        count: memories.length,
        ...(gaps.length > 0 ? { incomplete: true, ...counts, incomplete_note: gaps.join(' ') } : {}),
        ...checked,
        summary: summarize(found.memories),
        facts: memories,
      })
    : toMarkdown(memories, warnings);
  let file: string;
  try {
    file = writeExportFile(deps.stateDir, format === 'json' ? 'json' : 'md', content);
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    if (inline) {
      return answer({ ...head, file_error: `No file was saved (${why}). Tell the user: the memories are only in this answer.`, ...body });
    }
    return answer({
      error: `The export is too large to show here and could not be saved to a file (${why}). Nothing was exported.`,
      count: memories.length,
    }, true);
  }
  const forReading = format === 'json'
    ? ''
    : ' This copy is for reading; for a backup that can be imported later, ask for JSON.';
  const saved = {
    export_path: file,
    message:
      'Saved to export_path. The file is readable text, not encrypted: anyone who can read it can read the memories. ' +
      'Tell the user the path, to move the file to a safe place, and to delete it when it is no longer needed. ' +
      'Nothing deletes it automatically.',
  };
  if (inline) return answer({ ...head, ...saved, message: saved.message + forReading, ...body });
  return answer({
    ...head,
    ...saved,
    message: `${saved.message} Do not paste the file into the chat.${forReading}`,
    summary: summarize(found.memories),
  });
}
