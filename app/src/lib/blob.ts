/**
 * The decrypted text of one vault row, in every format a client ever wrote:
 * the current one, the short keys of the first releases (`t`, `c`, `i`, `ea`),
 * `{text, metadata}`, and plain text.
 */
import { MEMORY_TYPES_V1 } from "./types";
import type { MemoryClaimV1, MemoryEntityV1, MemoryTypeV1 } from "./types";

/** Type codes of the older formats. Same table as the plugin and the MCP server. */
const OLD_TYPES: Record<string, MemoryTypeV1> = {
  fact: "claim",
  claim: "claim",
  context: "claim",
  ctx: "claim",
  decision: "claim",
  dec: "claim",
  preference: "preference",
  pref: "preference",
  rule: "directive",
  goal: "commitment",
  episodic: "episode",
  epi: "episode",
  summary: "summary",
  sum: "summary",
};

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const oldType = (token: unknown): MemoryTypeV1 => OLD_TYPES[String(token)] ?? "claim";

/**
 * The row as a claim. `'digest'` for a compiled digest, which is not a memory.
 * Throws when there is no text to show, so that the row counts as unreadable.
 */
export function readBlob(plaintext: string): MemoryClaimV1 | "digest" {
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(plaintext);
    raw = record(parsed);
  } catch {
    raw = {};
  }
  if (raw.c === "dig") return "digest";

  if (typeof raw.t === "string") {
    // Short keys. `st: "p"` is a pin; `ea` is the date of the memory.
    if (!raw.t) throw new Error("no text");
    const entities: MemoryEntityV1[] = Array.isArray(raw.e)
      ? (raw.e as Array<{ n: string; tp?: string; r?: string }>).map((e) => ({
          name: e.n,
          type: e.tp,
          ...(e.r ? { role: e.r } : {}),
        }))
      : [];
    return {
      text: raw.t,
      type: oldType(raw.c),
      created_at: text(raw.ea),
      importance: typeof raw.i === "number" ? raw.i : undefined,
      ...(entities.length ? { entities } : {}),
      ...(raw.st === "p" ? { pin_status: "pinned" as const } : {}),
    } as MemoryClaimV1;
  }

  if (typeof raw.text === "string") {
    if (!raw.text) throw new Error("no text");
    const metadata = record(raw.metadata);
    // The current format carries `type` at the top (also without a version).
    if (typeof raw.type === "string" || raw.schema_version !== undefined || Array.isArray(raw.tags)) {
      return raw as unknown as MemoryClaimV1;
    }
    const importance = typeof metadata.importance === "number" ? metadata.importance : undefined;
    return {
      ...raw,
      text: raw.text,
      type: oldType(metadata.type),
      created_at: text(raw.created_at) ?? text(metadata.created_at),
      // This format held importance from 0 to 1.
      importance: importance !== undefined && importance <= 1 ? Math.round(importance * 10) : importance,
    } as unknown as MemoryClaimV1;
  }

  // Plain text, or a shape no client is known to write: kept as it is.
  if (!plaintext.trim()) throw new Error("no text");
  return { text: plaintext, type: MEMORY_TYPES_V1[0] } as MemoryClaimV1;
}
