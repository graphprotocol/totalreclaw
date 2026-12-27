// GENERATED from mcp/src/pii-check.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * The sensitive-data check of a memory: what is read, and what is left out.
 * Shared with the OpenClaw plugin, which holds a generated copy
 * (skill/scripts/sync-forget.mjs). No host code here: the questions to the user
 * and the tool names stay with each host.
 *
 * Decision logic, categories and messages live in `@totalreclaw/core`
 * `piiFilter`. Logging rule: never log the screened text.
 */

import { corePiiFilter } from './shims.js';

/** Tool parameter that overrides a `block` on an explicit remember. */
export const ALLOW_SENSITIVE_PARAM = 'allow_sensitive';
/** Category reported when the core filter itself is unavailable or failed. */
export const FILTER_ERROR_CATEGORY = 'filter_error';

export interface PiiDecision {
  decision: 'allow' | 'block' | 'flag';
  category?: string;
  message?: string;
}

/** Added to `next_step` when a field besides the text was blocked. */
export function fieldsNextStep(fields: string[]): string {
  return `Sensitive part: ${fields.join(', ')}. Show the user what you sent there, and send it again unchanged.`;
}

type PiiFilterFn = (text: string) => string;

let _filterOverride: PiiFilterFn | null = null;

/** Test hook: replace the core binding. Pass `null` to restore it. */
export function _setPiiFilterForTests(fn: PiiFilterFn | null): void {
  _filterOverride = fn;
}

function coreFilter(): PiiFilterFn {
  return _filterOverride ?? corePiiFilter;
}

let warn = (line: string): void => console.error(line);

/** A host that writes its own line about a failed check replaces this one. */
export function setPiiWarn(fn: (line: string) => void): void {
  warn = fn;
}

/** Run the core filter on `text`. Never throws. */
export function piiDecision(text: string): PiiDecision {
  try {
    const raw = JSON.parse(coreFilter()(text)) as Record<string, unknown>;
    const decision = String(raw.decision);
    if (decision !== 'allow' && decision !== 'block' && decision !== 'flag') {
      throw new Error('unknown decision');
    }
    return {
      decision,
      category: typeof raw.category === 'string' ? raw.category : undefined,
      message: typeof raw.message === 'string' ? raw.message : undefined,
    };
  } catch (err) {
    warn(
      `[pii] pii_filter unavailable (${err instanceof Error ? err.name : 'error'}); ` +
        `treating text as flag/${FILTER_ERROR_CATEGORY}`,
    );
    return { decision: 'flag', category: FILTER_ERROR_CATEGORY };
  }
}

/** What is stored with a memory besides its text. */
export interface MemoryFields {
  text: string;
  /** Stored with the fact, so it is checked like the text. */
  reasoning?: unknown;
  /** Other free text that is stored, by field name. */
  others?: Record<string, unknown>;
  /** A summary's list entries: each was checked on its own, here they are read with the rest. */
  entries?: string[];
  /** Answers the filter already gave, so that no text is asked twice. */
  asked?: Map<string, PiiDecision>;
}

interface BlockedField {
  name: string;
  field: string;
  result: PiiDecision;
}

/** Above this many parts only the text is paired with each, and neighbours. */
const PAIRED_PARTS = 200;
/** A longer part is paired by its start and end only; on its own it is read whole. */
const LONG_PART = 1_000;
const PART_EDGE = 500;
/** Fields that hold ids and fixed codes: checked on their own, not read together. */
const CODE_FIELDS = new Set(['subtype', 'session_id', 'source_message_ids', 'import_source']);

interface Part {
  name: string;
  value: string;
}

function ask(text: string, asked: Map<string, PiiDecision>): PiiDecision {
  const known = asked.get(text);
  if (known) return known;
  const result = piiDecision(text);
  asked.set(text, result);
  return result;
}

const nameTogether = (a: string, b: string): string => (a === b ? `${a} together` : `${a} and ${b} together`);

/**
 * The parts of one memory read together: every two, in both orders, and all as
 * one text ("PIN code" and "4821" can stand in any two of them). Joined with a
 * space: core reads no card or account number over a line end. Returns what is
 * not `allow`.
 */
function readTogether(parts: Part[], asked: Map<string, PiiDecision>): BlockedField[] {
  if (parts.length < 2) return [];
  const short = parts.map((p) =>
    p.value.length > LONG_PART ? `${p.value.slice(0, PART_EDGE)} ${p.value.slice(-PART_EDGE)}` : p.value);
  const hits: BlockedField[] = [];
  const read = (name: string, field: string): void => {
    const result = ask(field, asked);
    if (result.decision !== 'allow') hits.push({ name, field, result });
  };
  const firsts = parts.length > PAIRED_PARTS ? 1 : parts.length;
  for (let i = 0; i < firsts; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const name = nameTogether(parts[i]!.name, parts[j]!.name);
      read(name, `${short[i]} ${short[j]}`);
      read(name, `${short[j]} ${short[i]}`);
    }
  }
  // With more parts than are paired, two that stand next to each other still are.
  for (let i = 1; firsts === 1 && i + 1 < parts.length; i++) {
    const name = nameTogether(parts[i]!.name, parts[i + 1]!.name);
    read(name, `${short[i]} ${short[i + 1]}`);
    read(name, `${short[i + 1]} ${short[i]}`);
  }
  read('all fields together', parts.map((p) => p.value).join(' '));
  return hits;
}

const asParts = (fields: Array<[string, unknown]>): Part[] =>
  fields.flatMap(([name, value]) => (typeof value === 'string' && value !== '' ? [{ name, value }] : []));

const entryParts = (entries: string[]): Part[] => asParts(entries.map((e): [string, unknown] => ['list entries', e]));

export function checkFields(m: MemoryFields): { decision: PiiDecision; blocked: BlockedField[] } {
  const asked = m.asked ?? new Map<string, PiiDecision>();
  const fields: Array<[string, unknown]> = Object.entries({ text: m.text, reasoning: m.reasoning, ...m.others });
  const results = asParts(fields).map(({ name, value }) => ({ name, field: value, result: ask(value, asked) }));
  const parts = [...asParts(fields.filter(([name]) => !CODE_FIELDS.has(name))), ...entryParts(m.entries ?? [])];
  for (const hit of readTogether(parts, asked)) {
    if (!results.some((r) => r.result.decision === hit.result.decision && r.result.category === hit.result.category)) {
      results.push(hit);
    }
  }
  const blocked = results.filter((r) => r.result.decision === 'block');
  if (blocked.length === 0) {
    const flagged = results.find((r) => r.result.decision !== 'allow')?.result;
    return { decision: flagged ?? { decision: 'allow' }, blocked };
  }
  const each = new Map(blocked.map((b) => [b.result.category, b.result.message]));
  return {
    blocked,
    decision: {
      decision: 'block',
      category: [...each.keys()].map(String).join(', '),
      message: [...each.values()].filter(Boolean).join(' ') || undefined,
    },
  };
}

/**
 * {@link piiDecision} over every free text that is stored with a memory. The
 * strictest decision wins; blocked fields of two categories name both.
 */
export function memoryDecision(m: MemoryFields): PiiDecision {
  return checkFields(m).decision;
}

/**
 * Strict opt-in: only JSON `true` or the string "true" count. A stringly-typed
 * "false" must not override a block.
 */
export function parseAllowSensitive(value: unknown): boolean {
  if (value === true) return true;
  return typeof value === 'string' && value.trim().toLowerCase() === 'true';
}

/**
 * `value` cut to `max` characters, unless the whole of it is blocked: a cut can
 * hide part of a card number or a key. A blocked value stays whole, so that the
 * check before the write sees it and stops the memory.
 */
export function cutChecked(value: string, max: number): string {
  return value.length > max && piiDecision(value).decision === 'block' ? value : value.slice(0, max);
}

/**
 * A summary before it is stored. A list entry (outcome, file name, …) that is
 * not `allow` is removed on its own, and so is a blocked `session_id`.
 * `entries` are the kept ones, for {@link checkFields}. `failed`: the filter
 * itself did not run on an entry or on a text read together, so the caller
 * stores nothing rather than a summary without its lists.
 */
export function cleanSummary(
  text: string,
  metadata: Record<string, unknown>,
): {
  metadata: Record<string, unknown>;
  removed: number;
  categories: string[];
  failed: boolean;
  entries: string[];
  asked: Map<string, PiiDecision>;
} {
  let removed = 0;
  let failed = false;
  const categories = new Set<string>();
  const storable = (value: string): boolean => {
    const result = piiDecision(value);
    if (result.category === FILTER_ERROR_CATEGORY) failed = true;
    if (result.decision !== 'allow') categories.add(String(result.category));
    return result.decision === 'allow';
  };
  const cleaned: Record<string, unknown> = {};
  const entries: string[] = [];
  for (const [key, value] of Object.entries(metadata)) {
    if (Array.isArray(value)) {
      let kept = value.filter((v) => storable(String(v)));
      // Two harmless entries can hold one value: "PIN code" and "4821".
      if (kept.length > 1 && !storable(kept.map(String).join(' '))) kept = [];
      removed += value.length - kept.length;
      cleaned[key] = kept;
      entries.push(...kept.map(String));
    } else {
      const id = key === 'session_id' ? piiDecision(String(value)) : undefined;
      if (id?.decision === 'block') {
        removed += 1;
        categories.add(String(id.category));
      } else {
        cleaned[key] = value;
      }
    }
  }
  // Asked once: a second run could fail where the first one found a value.
  const asked = new Map<string, PiiDecision>();
  const together = readTogether([...asParts([['text', text]]), ...entryParts(entries)], asked);
  // A check that cannot run on it is not a pass.
  if (together.some((h) => h.result.category === FILTER_ERROR_CATEGORY)) failed = true;
  return { metadata: cleaned, removed, categories: [...categories], failed, entries, asked };
}
