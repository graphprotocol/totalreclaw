/**
 * `totalreclaw_export` on the managed service: every active memory of the
 * account, decrypted on this computer, as JSON or Markdown.
 *
 * A read that fails is an error, never a shorter file. Rows that cannot be
 * decrypted are counted and the answer says it is incomplete. The JSON format
 * is in docs/specs/totalreclaw/export-format.md; an import reads it.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blobIsPinned, isDigestBlob, readBlobUnified, recallType } from '../claims-helper.js';
import { readAllPages, type VaultRow } from '../forget/sweep.js';
import { RECALL_DATA_NOTE, RECALL_DATA_SOURCE } from '../recall-format.js';
import { toPayloadId } from './fact-ids.js';

/** As Hermes: larger exports go to a file, so the host does not cut them. */
export const EXPORT_INLINE_MAX_BYTES = 20_000;
/** An export is the whole vault in readable text: old files are removed. */
const EXPORT_RETENTION_MS = 24 * 60 * 60 * 1000;
const FILE_PREFIX = 'totalreclaw-export-';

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
}

export interface ExportDeps {
  owner: string;
  readPage(afterId: string | null, size: number): Promise<VaultRow[]>;
  /**
   * The rows read, without removed and forgotten ones, and with the rows this
   * process wrote that the index may not list yet. Throws when that cannot be told.
   */
  settle(rows: VaultRow[]): Promise<VaultRow[]>;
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

function toMarkdown(memories: ExportedMemory[]): string {
  const lines = memories.map((m) => {
    const about = Object.entries(m)
      .filter(([key]) => !['id', 'text', 'type', 'timestamp', 'entities'].includes(key))
      .map(([key, value]) => `${key}: ${oneLine(String(value))}`);
    if (m.entities) about.push(`entities: ${m.entities.map((e) => oneLine(`${e.name} (${e.type})`)).join(', ')}`);
    return `- **[${m.type}]** ${oneLine(m.text)}\n  ${[`id: ${m.id}`, ...about].join(' | ')}`;
  });
  return `# TotalReclaw memories (${memories.length})\n\n${lines.join('\n')}\n`;
}

const bare = (m: ExportedMemory): ExportedMemory => ({ id: m.id, text: m.text, type: m.type });

function summarize(memories: ExportedMemory[]): Record<string, Record<string, number>> {
  const count = (key: 'type' | 'source'): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const m of memories) out[m[key] ?? 'unknown'] = (out[m[key] ?? 'unknown'] ?? 0) + 1;
    return out;
  };
  return { by_type: count('type'), by_source: count('source') };
}

/** Removes exports older than a day. Only our own regular files; never fails the export. */
function pruneOld(dir: string, now: number): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(FILE_PREFIX) || !/\.(json|md)$/.test(name)) continue;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs > EXPORT_RETENTION_MS) fs.unlinkSync(file);
    }
  } catch {
    // Best effort.
  }
}

/**
 * Writes a new file only its owner can read, in `<stateDir>/exports`. Never
 * writes over a file and never through a link.
 */
export function writeExportFile(stateDir: string, extension: 'json' | 'md', content: string, now = new Date()): string {
  const dir = path.join(stateDir, 'exports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('the exports folder is a link or a file');
  fs.chmodSync(dir, 0o700);
  pruneOld(dir, now.getTime());
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${FILE_PREFIX}${stamp}${n > 1 ? `-${n}` : ''}.${extension}`);
    let fd: number;
    try {
      // `wx` is O_EXCL: it fails on any name that exists, links included.
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && n < 100) continue;
      throw err;
    }
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } catch (err) {
      fs.closeSync(fd);
      fs.rmSync(file, { force: true }); // half a file must not look like an export
      throw err;
    }
    fs.closeSync(fd);
    return file;
  }
}

/** The tool's answer. A failed read is thrown to the caller. */
export async function exportMemories(
  deps: ExportDeps,
  args: { format?: unknown; include_metadata?: unknown },
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  const format: ExportFormat = args.format === 'json' ? 'json' : 'markdown';
  const answer = (body: Record<string, unknown>, isError = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(body) }],
    ...(isError ? { isError: true } : {}),
  });

  const found = await collectMemories(deps);
  const { unreadable } = found;
  const memories = args.include_metadata === false ? found.memories.map(bare) : found.memories;
  const missing = unreadable > 0
    ? {
        incomplete: true,
        unreadable,
        incomplete_note: `${unreadable} memories could not be decrypted and are NOT in this export. Tell the user.`,
      }
    : {};
  if (memories.length === 0) {
    if (unreadable > 0) {
      return answer({ error: `None of the ${unreadable} memories could be decrypted, so nothing was exported.`, ...missing }, true);
    }
    return answer({ count: 0, message: 'There are no memories to export.' });
  }

  const head = { source: RECALL_DATA_SOURCE, note: RECALL_DATA_NOTE, ...missing, count: memories.length, format };
  const body = format === 'json' ? { facts: memories } : { markdown: toMarkdown(memories) };
  if (Buffer.byteLength(JSON.stringify(body), 'utf8') <= EXPORT_INLINE_MAX_BYTES) {
    return answer({ ...head, ...body });
  }

  const content = format === 'json'
    ? JSON.stringify({
        format: 'totalreclaw-export',
        version: 1,
        exported_at: new Date().toISOString(),
        count: memories.length,
        ...(unreadable > 0 ? { incomplete: true, unreadable } : {}),
        summary: summarize(found.memories),
        facts: memories,
      })
    : toMarkdown(memories);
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
    count: memories.length,
    format,
    summary: summarize(found.memories),
    export_path: file,
    message:
      'Saved to export_path. The file is readable text, not encrypted: anyone who can read it can read the memories. ' +
      'It is removed by a later export after 24 hours, so copy it elsewhere to keep it. ' +
      'Tell the user the path; do not paste the file into the chat.',
  });
}
