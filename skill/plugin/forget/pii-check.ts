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
  /** A summary's text read together with its list entries, and the filter's answer for it. */
  withEntries?: { field: string; result: PiiDecision };
}

interface BlockedField {
  name: string;
  field: string;
  result: PiiDecision;
}

/** Fields that hold ids and fixed codes: checked on their own, not read next to the text. */
const CODE_FIELDS = new Set(['subtype', 'session_id', 'source_message_ids', 'import_source']);

export function checkFields(m: MemoryFields): { decision: PiiDecision; blocked: BlockedField[] } {
  const results = Object.entries({ text: m.text, reasoning: m.reasoning, ...m.others })
    .filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== '')
    .map(([name, field]) => ({ name, field, result: piiDecision(field) }));
  if (typeof m.reasoning === 'string' && m.reasoning) {
    // The reason is also read next to the text: "PIN code" and "4821".
    const field = `${m.text}\n${m.reasoning}`;
    const result = piiDecision(field);
    if (!results.some((r) => r.result.decision === 'block' && r.result.category === result.category)) {
      results.push({ name: 'text and reasoning together', field, result });
    }
  }
  if (m.withEntries) {
    // A summary's text and its entries go into one memory: "PIN code" and "4821".
    const { field, result } = m.withEntries;
    if (result.decision === 'block' && !results.some((r) => r.result.decision === 'block' && r.result.category === result.category)) {
      results.push({ name: 'text and list entries together', field, result });
    }
  }
  // The text is read next to each other detail, and next to all of them: a
  // name can stand between "PIN code" in the text and its number in a role.
  const details = Object.entries(m.others ?? {})
    .filter((e): e is [string, string] => !CODE_FIELDS.has(e[0]) && typeof e[1] === 'string' && e[1] !== '');
  const together: Array<[string, unknown[]]> = details.map(([name, value]) => [`text and ${name} together`, [m.text, value]]);
  if (details.length > 1) together.push(['all fields together', [m.text, m.reasoning, ...details.map(([, v]) => v)]]);
  for (const [name, parts] of together) {
    const field = parts.filter((v) => typeof v === 'string' && v !== '').join('\n');
    const result = piiDecision(field);
    if (result.decision !== 'allow' && !results.some((r) => r.result.decision === result.decision && r.result.category === result.category)) {
      results.push({ name, field, result });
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
 * `withEntries` is the text read together with the kept entries. `failed`: the
 * filter itself did not run on an entry or on that joined text, so the caller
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
  withEntries: MemoryFields['withEntries'];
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
      if (kept.length > 1 && !storable(kept.map(String).join('\n'))) kept = [];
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
  let withEntries: MemoryFields['withEntries'];
  if (entries.length > 0) {
    const field = [text, ...entries].join('\n');
    withEntries = { field, result: piiDecision(field) };
    // A check that cannot run on it is not a pass.
    if (withEntries.result.category === FILTER_ERROR_CATEGORY) failed = true;
    // And next to each entry: another one can stand between the text and a number.
    for (const entry of entries) {
      if (withEntries.result.decision === 'block') break;
      const pair = `${text}\n${entry}`;
      const result = piiDecision(pair);
      if (result.category === FILTER_ERROR_CATEGORY) failed = true;
      if (result.decision === 'block') withEntries = { field: pair, result };
    }
  }
  return { metadata: cleaned, removed, categories: [...categories], failed, withEntries };
}
