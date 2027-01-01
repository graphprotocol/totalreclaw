/**
 * Vault export serializers (#323 — one-click plain-text portability).
 *
 * Both formats mirror the MCP server's `totalreclaw_export` output
 * (mcp/src/tools/export.ts) so an SPA export round-trips through the MCP
 * `totalreclaw_import` tool:
 *   - JSON: `{ version, exported_at, facts: [...] }` — the importer's
 *     `parseJsonContent` reads `facts[].text/importance/type/id` and
 *     tolerates every additional field.
 *   - Markdown: `## <text>` sections separated by `---` with
 *     `**Importance:**` / `**Type:**` bullets and an `ID: \`…\`` line —
 *     exactly what the importer's `parseMarkdownContent` matches.
 *
 * Everything here is pure serialization of already-decrypted items; the
 * plaintext never leaves the browser.
 */
import { MEMORY_SOURCES } from "./types";
import type { MemoryClaimV1, VaultItem } from "./types";

/** What the file holds is what is stored, not what the screen shows. */
const claimOf = (item: VaultItem): MemoryClaimV1 => item.asStored ?? item.claim;

/** `totalreclaw-export` version 1: docs/specs/totalreclaw/export-format.md. */
export const EXPORT_VERSION = 1;

/** `totalreclaw-memories-<YYYYMMDDTHHMMSSZ>.<ext>` (UTC), the name of every client. */
export function exportFilename(ext: "json" | "md", now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `totalreclaw-memories-${stamp}.${ext}`;
}

/** v1 importance is a 1–10 integer; default to the rubric midpoint. */
function importanceOf(item: VaultItem): number {
  const raw = item.claim.importance;
  if (typeof raw !== "number" || Number.isNaN(raw)) return 5;
  // Legacy blobs occasionally carry the 0–1 normalized scale.
  const scaled = raw > 0 && raw < 1 ? raw * 10 : raw;
  return Math.min(10, Math.max(1, Math.round(scaled)));
}

function exportedFact(item: VaultItem): Record<string, unknown> {
  const c = claimOf(item);
  const base: Record<string, unknown> = {
    id: item.id,
    text: c.text,
    importance: importanceOf(item),
    // The date of the memory itself; the date it was stored when it has none.
    created_at: c.created_at || item.createdAt.toISOString(),
    // As the other exports write it: when it was stored.
    timestamp: (item.recordDate ?? item.createdAt).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"),
    type: item.type,
  };
  if (c.source) base.source = c.source;
  if (c.scope) base.scope = c.scope;
  if (c.volatility) base.volatility = c.volatility;
  if (c.reasoning) base.reasoning = c.reasoning;
  if (c.expires_at) base.expires_at = c.expires_at;
  if (c.confidence != null) base.confidence = c.confidence;
  // Stored as `superseded_by`, and it is the id of the OLDER copy this memory
  // replaced. The name reads as the opposite, so the file says `replaces`.
  if (c.superseded_by) base.replaces = c.superseded_by;
  if (c.entities?.length) base.entities = c.entities;
  // Additive fields the MCP export doesn't carry (importers ignore them).
  if (c.agent_name) base.agent_name = c.agent_name;
  if (item.pinned) {
    base.pinned = true;
    base.pin_status = c.pin_status ?? "pinned";
  }
  if (c.metadata?.session_id) base.session_id = c.metadata.session_id;
  if (c.metadata?.import_source) base.import_source = c.metadata.import_source;
  // As stored: a session summary keeps much of its content here. In the file,
  // an absent key means no value.
  const metadata = c.metadata ?? (Array.isArray(c.tags) && c.tags.length ? { tags: c.tags } : undefined);
  if (metadata && Object.keys(metadata).length) base.metadata = metadata;
  if (item.stored) base.stored = item.stored;
  return base;
}

/** What an export that is missing rows says. */
export const incompleteNote = (unreadable: number): string =>
  `INCOMPLETE: ${unreadable} ${unreadable === 1 ? "memory" : "memories"} could not be read and ${
    unreadable === 1 ? "is" : "are"
  } NOT in this export.`;

export const CHANGED_NOTE =
  "INCOMPLETE: the memories changed while they were read, so this export may miss some. Export again.";

/** A browser has no access to the list an agent keeps of forgotten memories. */
export const FORGOTTEN_NOTE =
  "This app cannot read your agent's list of forgotten memories: a forgotten memory is left out only when it was removed from the vault.";

export const RECENT_NOTE =
  "Memories saved in the last few minutes may not be in this export, and a copy removed a moment ago may still be in it.";

/** Why an export may miss something. */
export interface ExportGaps {
  unreadable?: number;
  /** More memories changed during the read than could be read again. */
  changed?: boolean;
}

export const missingNotes = (gaps: ExportGaps): string[] => [
  ...(gaps.unreadable ? [incompleteNote(gaps.unreadable)] : []),
  ...(gaps.changed ? [CHANGED_NOTE] : []),
];

const SOURCES: string[] = [...MEMORY_SOURCES, "unknown"];

function summarize(items: VaultItem[]): Record<string, Record<string, number>> {
  const byType: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const item of items) {
    byType[item.type] = (byType[item.type] ?? 0) + 1;
    // A stored source is free text; only the names of the taxonomy are repeated here.
    const stored = claimOf(item).source;
    const source = stored === undefined ? "unknown" : SOURCES.includes(String(stored)) ? String(stored) : "other";
    bySource[source] = (bySource[source] ?? 0) + 1;
  }
  return { by_type: byType, by_source: bySource };
}

export function toExportJson(items: VaultItem[], now: Date = new Date(), gaps: ExportGaps = {}): string {
  const missing = missingNotes(gaps);
  return JSON.stringify(
    {
      format: "totalreclaw-export",
      version: EXPORT_VERSION,
      exported_at: now.toISOString(),
      count: items.length,
      ...(gaps.unreadable ? { unreadable: gaps.unreadable } : {}),
      ...(gaps.changed ? { changed_during_export: true } : {}),
      ...(missing.length ? { incomplete: true, incomplete_note: missing.join(" ") } : {}),
      forgotten_check: FORGOTTEN_NOTE,
      recent_note: RECENT_NOTE,
      summary: summarize(items),
      facts: items.map(exportedFact),
    },
    null,
    2,
  );
}

/** One line, with nothing a viewer would run or load: a stored text must not
 *  look like a second memory, or fetch from the net when the file is opened. */
const oneLine = (value: unknown): string =>
  (typeof value === "string" ? value : String(JSON.stringify(value)))
    .replace(/\s+/g, " ")
    .replace(/</g, "&lt;")
    .replace(/!\[/g, "!\\[");

export function toExportMarkdown(items: VaultItem[], now: Date = new Date(), gaps: ExportGaps = {}): string {
  const lines: string[] = [
    `# TotalReclaw Export`,
    ``,
    `**Exported:** ${now.toISOString()}`,
    `**Total Facts:** ${items.length}`,
    ``,
    ...[...missingNotes(gaps).map((n) => `**${n}**`), RECENT_NOTE, FORGOTTEN_NOTE].flatMap((n) => [n, ``]),
    `---`,
    ``,
  ];

  for (const item of items) {
    const c = claimOf(item);
    lines.push(`## ${oneLine(c.text)}`);
    lines.push(``);
    lines.push(`- **Importance:** ${importanceOf(item)}/10`);
    lines.push(`- **Created:** ${oneLine(c.created_at || item.createdAt.toISOString())}`);
    lines.push(`- **Type:** ${oneLine(item.type)}`);
    if (c.source) lines.push(`- **Source:** ${oneLine(c.source)}`);
    if (c.scope) lines.push(`- **Scope:** ${oneLine(c.scope)}`);
    if (c.reasoning) lines.push(`- **Reasoning:** ${oneLine(c.reasoning)}`);
    if (c.volatility) lines.push(`- **Volatility:** ${oneLine(c.volatility)}`);
    if (Array.isArray(c.tags) && c.tags.length) lines.push(`- **Tags:** ${oneLine(c.tags.join(", "))}`);
    for (const [key, value] of Object.entries(c.metadata ?? {})) {
      lines.push(`- **${oneLine(key)}:** ${oneLine(value)}`);
    }
    lines.push(``);
    lines.push(`ID: \`${item.id}\``);
    lines.push(``);
    lines.push(`---`);
    lines.push(``);
  }

  return lines.join("\n");
}
