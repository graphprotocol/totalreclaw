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
  superseded_by?: string;
}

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
  const entities = Array.isArray(raw.entities)
    ? (raw.entities as ExportedFact['entities'])
    : Array.isArray(raw.e)
      ? (raw.e as Array<{ n: string; tp: string; r?: string }>).map((e) => ({
          name: e.n,
          type: e.tp,
          ...(e.r ? { role: e.r } : {}),
        }))
      : undefined;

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
    superseded_by: v1 ? text(raw.superseded_by) : undefined,
  };
  return JSON.parse(JSON.stringify(fact)) as ExportedFact;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

export const unreadableNote = (unreadable: number): string =>
  `INCOMPLETE: ${unreadable} memories could not be read and are NOT in this export.`;

export const FORGOTTEN_UNREAD_NOTE =
  'The list of forgotten memories cannot all be read, so this export may hold memories that were forgotten.';

export function toMarkdown(facts: ExportedFact[], unreadable: number, forgottenUnread = false): string {
  if (facts.length === 0) return '*No memories stored.*';
  const lines = facts.map((f) => {
    const about = Object.entries(f)
      .filter(([key]) => !['id', 'text', 'type', 'timestamp', 'entities', 'metadata'].includes(key))
      .map(([key, value]) => `${key}: ${oneLine(String(value))}`);
    // A session summary keeps much of its content here.
    for (const [key, value] of Object.entries(f.metadata)) {
      if (Object.hasOwn(f, key)) continue; // shown above
      about.push(`${key}: ${oneLine(typeof value === 'string' ? value : JSON.stringify(value))}`);
    }
    if (f.entities) about.push(`entities: ${f.entities.map((e) => oneLine(`${e.name} (${e.type})`)).join(', ')}`);
    return `- **[${f.type}]** ${oneLine(f.text)}\n  ${[`id: ${f.id}`, ...about].join(' | ')}`;
  });
  const warnings = [
    ...(unreadable > 0 ? [unreadableNote(unreadable)] : []),
    ...(forgottenUnread ? [FORGOTTEN_UNREAD_NOTE] : []),
  ].map((w) => `**${w}**\n\n`).join('');
  return `# Exported Memories (${facts.length})\n\n${warnings}${lines.join('\n')}`;
}

/** What the JSON file and the JSON answers say about an export that may be wrong. */
export const exportWarnings = (unreadable: number, forgottenUnread: boolean): Record<string, unknown> => ({
  ...(unreadable > 0 ? { incomplete: true, incomplete_note: unreadableNote(unreadable) } : {}),
  ...(forgottenUnread ? { forgotten_check: FORGOTTEN_UNREAD_NOTE } : {}),
});

function countBy(facts: ExportedFact[], key: 'type' | 'source'): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of facts) {
    const value = f[key];
    if (value) out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

/** The content of an export file. The JSON form is `totalreclaw-export` version 1. */
export function toFileContent(
  facts: ExportedFact[], unreadable: number, format: ExportFormat, now: Date, forgottenUnread = false,
): string {
  if (format === 'markdown') return `${toMarkdown(facts, unreadable, forgottenUnread)}\n`;
  return `${JSON.stringify({
    format: 'totalreclaw-export',
    version: 1,
    exported_at: now.toISOString(),
    count: facts.length,
    ...(unreadable > 0 ? { unreadable } : {}),
    ...exportWarnings(unreadable, forgottenUnread),
    summary: { by_type: countBy(facts, 'type'), by_source: countBy(facts, 'source') },
    facts,
  }, null, 2)}\n`;
}
