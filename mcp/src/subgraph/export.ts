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
import { toPayloadId } from './fact-ids.js';

/** As Hermes: larger exports go to a file, so the host does not cut them. */
export const EXPORT_INLINE_MAX_BYTES = 20_000;
/** An export is the whole vault in readable text: old files are removed. */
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
  expires_at?: string;
  superseded_by?: string;
  /** As stored. A session summary keeps much of its content here. */
  metadata?: Record<string, unknown>;
}

export interface ExportDeps {
  owner: string;
  readPage(afterId: string | null, size: number): Promise<VaultRow[]>;
  /**
   * The rows read, without removed and forgotten ones, and with the rows this
   * process wrote that the index may not list yet. Throws when that cannot be told.
   */
  settle(rows: VaultRow[]): Promise<VaultRow[]>;
  /** True when some of the forgotten list cannot be read. Asked after `settle`. */
  forgottenUnread(): boolean;
  /** Decrypt a hex blob. Throws. */
  decryptBlob(hex: string): string;
  stateDir: string;
  log?(line: string): void;
}

const isStub = (hex: string): boolean => /^(0x)?0*$/i.test(hex);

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
  const entities = Array.isArray(raw.entities)
    ? (raw.entities as ExportedMemory['entities'])
    : Array.isArray(raw.e)
      ? (raw.e as Array<{ n: string; tp: string; r?: string }>).map((e) => ({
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
    superseded_by: text(raw.superseded_by),
    metadata: Object.keys(nested).length > 0 ? nested : undefined,
  };
  return JSON.parse(JSON.stringify(memory)) as ExportedMemory;
}

/** Every memory of the account, oldest first, and how many could not be read. */
export async function collectMemories(deps: ExportDeps): Promise<{ memories: ExportedMemory[]; unreadable: number }> {
  const pages = await readAllPages((after, size) => deps.readPage(after, size), deps.log);
  // One memory per payload id. On DataEdge V1 both id forms can come back: the bare row is the memory.
  const rows = new Map<string, VaultRow>();
  for (const row of await deps.settle(pages)) {
    const id = toPayloadId(deps.owner, row.id);
    if (isStub(row.encryptedBlob)) continue;
    const have = rows.get(id);
    if (!have || (row.id === id && have.id !== id)) rows.set(id, row);
  }
  const memories: ExportedMemory[] = [];
  let unreadable = 0;
  for (const [id, row] of rows) {
    try {
      const blob = deps.decryptBlob(row.encryptedBlob);
      if (isDigestBlob(blob)) continue;
      memories.push(toMemory(id, blob, row));
    } catch {
      unreadable++;
    }
  }
  memories.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '') || a.id.localeCompare(b.id));
  return { memories, unreadable };
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

const unreadableNote = (n: number): string =>
  `${n} memories could not be decrypted and are NOT in this export. Try the export again.`;

function toMarkdown(memories: ExportedMemory[], warnings: string[]): string {
  const note = warnings.map((w) => `**${w}**\n\n`).join('');
  const lines = memories.map((m) => {
    const about = Object.entries(m)
      .filter(([key]) => !['id', 'text', 'type', 'entities', 'metadata'].includes(key))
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

function summarize(memories: ExportedMemory[]): Record<string, Record<string, number>> {
  const count = (key: 'type' | 'source'): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const m of memories) out[m[key] ?? 'unknown'] = (out[m[key] ?? 'unknown'] ?? 0) + 1;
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
  const { unreadable } = found;
  const memories = args.include_metadata === false ? found.memories.map(bare) : found.memories;
  const forgottenNote = deps.forgottenUnread()
    ? 'The list of forgotten memories cannot all be read, so this export may hold memories that were forgotten.'
    : undefined;
  const warnings = [
    ...(unreadable > 0 ? [`Incomplete: ${unreadableNote(unreadable)}`] : []),
    ...(forgottenNote ? [forgottenNote] : []),
  ];
  const missing = unreadable > 0
    ? {
        incomplete: true,
        unreadable,
        incomplete_note: `${unreadableNote(unreadable)} Tell the user.`,
      }
    : {};
  if (memories.length === 0) {
    if (unreadable > 0) {
      return answer({ error: `None of the ${unreadable} memories could be decrypted, so nothing was exported.`, ...missing }, true);
    }
    return answer({ count: 0, message: 'There are no memories to export.' });
  }

  const checked = forgottenNote ? { forgotten_check: forgottenNote } : {};
  const head = { source: RECALL_DATA_SOURCE, note: RECALL_DATA_NOTE, ...missing, ...checked, count: memories.length, format };
  const body = format === 'json' ? { facts: memories } : { markdown: toMarkdown(memories, warnings) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') <= EXPORT_INLINE_MAX_BYTES) {
    return answer({ ...head, ...body });
  }

  const content = format === 'json'
    ? JSON.stringify({
        format: 'totalreclaw-export',
        version: 1,
        exported_at: new Date().toISOString(),
        count: memories.length,
        ...(unreadable > 0 ? { incomplete: true, unreadable, incomplete_note: unreadableNote(unreadable) } : {}),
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
    return answer({
      error: `The export is too large to show here and could not be saved to a file (${why}). Nothing was exported.`,
      count: memories.length,
    }, true);
  }
  return answer({
    ...missing,
    ...checked,
    count: memories.length,
    format,
    summary: summarize(found.memories),
    export_path: file,
    message:
      'Saved to export_path. The file is readable text, not encrypted: anyone who can read it can read the memories. ' +
      'Tell the user the path, to move the file to a safe place, and to delete it when it is no longer needed. ' +
      'Nothing deletes it automatically. Do not paste the file into the chat.',
  });
}
