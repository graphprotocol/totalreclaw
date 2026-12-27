/**
 * What an export holds, from the decrypted text of one memory, and the two file
 * formats. Same key names as the MCP server's export
 * (docs/specs/totalreclaw/export-format.md); `id`, `text`, `metadata` and
 * `created_at` are the keys the plugin's export always had.
 */

import {
  isDigestBlob,
  normalizeToV1Type,
  readClaimFromBlob,
  readV1Blob,
  V0_CATEGORY_TO_V1_TYPE,
} from '../extraction/claims-helper.js';
import { blobIsPinned } from '../extraction/write-gate.js';

export type ExportFormat = 'json' | 'markdown';

export interface ExportedFact {
  id: string;
  text: string;
  metadata: Record<string, unknown>;
  /** ISO 8601, from the memory itself, else when it was stored. */
  created_at: string;
  type: string;
  importance: number;
  /** When it was stored: `YYYY-MM-DD HH:MM:SS UTC`, or empty. */
  timestamp: string;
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
  /** Id of the older copy this memory replaced. Stored as `superseded_by`, which reads as the opposite. */
  replaces?: string;
  /** The whole stored object of a memory that is not in the current format. */
  stored?: Record<string, unknown>;
}

/** Why an export may miss something, or hold more than it should. */
export interface ExportGaps {
  unreadable: number;
  /** More memories changed during the read than could be read again. */
  changed?: boolean;
  forgottenUnread?: boolean;
  /** Forgotten memories that are still stored and were left out. */
  forgottenLeftOut?: number;
}

export const RECENT_NOTE =
  'Memories saved in the last few minutes may not be in this export, and a copy removed a moment ago may still be in it.';

export const forgottenLeftOutNote = (n: number): string =>
  `${n} forgotten ${n === 1 ? 'memory is' : 'memories are'} left out.`;

const TYPES = ['claim', 'preference', 'directive', 'commitment', 'episode', 'summary'];
const SOURCES = ['user', 'user-inferred', 'assistant', 'external', 'derived', 'unknown'];

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** One memory of the export. A digest is not a memory; a memory without text cannot be exported. */
export function toExportedFact(id: string, plain: string, storedAt: string): ExportedFact | 'digest' | 'unreadable' {
  if (isDigestBlob(plain)) return 'digest';
  let raw: Record<string, unknown> = {};
  try {
    raw = record(JSON.parse(plain));
  } catch {
    // A memory stored as plain text: it is exported as it is.
  }
  const v1 = readV1Blob(plain);
  const doc = readClaimFromBlob(plain);
  const body = v1?.text ?? doc.text;
  if (!body) return 'unreadable';

  const nested = record(raw.metadata);
  const seconds = parseInt(storedAt, 10);
  const stored = Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
  const shortKeys = typeof raw.t === 'string';
  const type = v1?.type
    ?? (shortKeys
      ? V0_CATEGORY_TO_V1_TYPE[String(raw.c)] ?? 'claim'
      : normalizeToV1Type(text(nested.type) ?? 'claim'));
  const objects = (list: unknown[]) => list.map(record);
  const entities = Array.isArray(raw.entities)
    ? (objects(raw.entities).filter((e) => typeof e.name === 'string') as ExportedFact['entities'])
    : Array.isArray(raw.e)
      ? (objects(raw.e).filter((e) => typeof e.n === 'string') as Array<{ n: string; tp: string; r?: string }>).map((e) => ({
          name: e.n,
          type: e.tp,
          ...(e.r ? { role: e.r } : {}),
        }))
      : undefined;

  const current = typeof raw.text === 'string' && TYPES.includes(String(raw.type))
    && (raw.schema_version === undefined || raw.schema_version === null || raw.schema_version === '1.0');

  // Some early current-format rows hold importance from 0 to 1.
  const fraction = typeof raw.importance === 'number' && raw.importance > 0 && raw.importance < 1;

  const fact: ExportedFact = {
    id,
    text: body,
    metadata: nested,
    created_at: text(v1?.createdAt) ?? text(raw.ea) ?? text(nested.created_at) ?? stored ?? new Date(0).toISOString(),
    type,
    importance: fraction ? Math.max(1, Math.round((raw.importance as number) * 10)) : v1?.importance ?? doc.importance,
    timestamp: stored ? `${stored.slice(0, 10)} ${stored.slice(11, 19)} UTC` : '',
    source: text(v1 ? raw.source : nested.source),
    scope: v1 ? text(raw.scope) : undefined,
    volatility: v1 ? text(raw.volatility) : undefined,
    reasoning: v1 ? text(raw.reasoning) : undefined,
    entities: entities?.length ? entities : undefined,
    pinned: blobIsPinned(plain) || undefined,
    import_source: text(nested.import_source),
    session_id: text(nested.session_id),
    agent_name: text(raw.agent_name) ?? text(nested.agent_name),
    confidence: v1 && typeof raw.confidence === 'number' ? raw.confidence : undefined,
    expires_at: v1 ? text(raw.expires_at) : undefined,
    replaces: v1 ? text(raw.superseded_by) : undefined,
    // Nothing of an older or unknown format is lost.
    stored: !current && Object.keys(raw).length > 0 ? raw : undefined,
  };
  return JSON.parse(JSON.stringify(fact)) as ExportedFact;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export const unreadableNote = (unreadable: number): string =>
  `INCOMPLETE: ${unreadable} memories could not be read and are NOT in this export.`;

export const FORGOTTEN_UNREAD_NOTE =
  'The list of forgotten memories cannot all be read, so this export may hold memories that were forgotten.';

export const CHANGED_NOTE =
  'INCOMPLETE: the memories changed while they were read, so this export may miss some. Export again.';

/** The reasons why memories may be missing, in words. */
export const missingNotes = (gaps: ExportGaps): string[] => [
  ...(gaps.unreadable > 0 ? [unreadableNote(gaps.unreadable)] : []),
  ...(gaps.changed ? [CHANGED_NOTE] : []),
];

export const allNotes = (gaps: ExportGaps): string[] => [
  ...missingNotes(gaps),
  ...(gaps.forgottenUnread ? [FORGOTTEN_UNREAD_NOTE] : []),
];

export function toMarkdown(facts: ExportedFact[], gaps: ExportGaps): string {
  const notes = [...allNotes(gaps), ...(gaps.forgottenLeftOut ? [forgottenLeftOutNote(gaps.forgottenLeftOut)] : [])];
  const warnings = notes.map((w) => `**${w}**\n\n`).join('') + `${RECENT_NOTE}\n\n`;
  if (facts.length === 0) return `${warnings}*No memories stored.*`;
  const lines = facts.map((f) => {
    const about = Object.entries(f)
      .filter(([key]) => !['id', 'text', 'type', 'timestamp', 'replaces', 'entities', 'metadata', 'stored'].includes(key))
      .map(([key, value]) => `${key}: ${oneLine(String(value))}`);
    // A session summary keeps much of its content here.
    for (const [key, value] of Object.entries(f.metadata)) {
      if (Object.hasOwn(f, key)) continue; // shown above
      about.push(`${key}: ${oneLine(typeof value === 'string' ? value : JSON.stringify(value))}`);
    }
    if (f.entities) about.push(`entities: ${f.entities.map((e) => oneLine(`${e.name} (${e.type})`)).join(', ')}`);
    return `- **[${f.type}]** ${oneLine(f.text)}\n  ${[`id: ${f.id}`, ...about].join(' | ')}`;
  });
  return `# Exported Memories (${facts.length})\n\n${warnings}${lines.join('\n')}`;
}

/** What the JSON file and the JSON answers say about an export that may be wrong. */
export function exportWarnings(gaps: ExportGaps): Record<string, unknown> {
  const missing = missingNotes(gaps);
  return {
    ...(gaps.changed ? { changed_during_export: true } : {}),
    ...(missing.length > 0 ? { incomplete: true, incomplete_note: missing.join(' ') } : {}),
    ...(gaps.forgottenUnread ? { forgotten_check: FORGOTTEN_UNREAD_NOTE } : {}),
  };
}

function summarize(facts: ExportedFact[]): Record<string, Record<string, number>> {
  const count = (key: 'type' | 'source'): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const f of facts) {
      // A stored source is free text; only the names of the taxonomy are repeated here.
      const value = f[key] ?? 'unknown';
      const name = key === 'type' || SOURCES.includes(value) ? value : 'other';
      out[name] = (out[name] ?? 0) + 1;
    }
    return out;
  };
  return { by_type: count('type'), by_source: count('source') };
}

/** The content of an export file. The JSON form is `totalreclaw-export` version 1. */
export function toFileContent(facts: ExportedFact[], gaps: ExportGaps, format: ExportFormat, now: Date): string {
  if (format === 'markdown') return `${toMarkdown(facts, gaps)}\n`;
  return `${JSON.stringify({
    format: 'totalreclaw-export',
    version: 1,
    exported_at: now.toISOString(),
    count: facts.length,
    ...(gaps.unreadable > 0 ? { unreadable: gaps.unreadable } : {}),
    ...exportWarnings(gaps),
    ...(gaps.forgottenLeftOut ? { forgotten_left_out: gaps.forgottenLeftOut } : {}),
    recent_note: RECENT_NOTE,
    summary: summarize(facts),
    // In the file, an absent key means no value.
    facts: facts.map((f) => (Object.keys(f.metadata).length > 0 ? f : { ...f, metadata: undefined })),
  }, null, 2)}\n`;
}
