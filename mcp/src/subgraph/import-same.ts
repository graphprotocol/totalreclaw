import { wellFormed } from '../recall-format.js';

/**
 * When two memories of an own export file, or one of the file and one of the
 * account, are the same. Hermes and the OpenClaw plugin follow the same rule;
 * the cases are in `tests/parity/fixtures/own-import-same-v1.json`.
 *
 * The same memory has the same normalized text and type; a session summary also
 * the same metadata, an episode the same UTC day. A missing type, or a missing
 * or future episode date, matches any. Pin, scope, reason and expiry are
 * details: the same memory with a detail the other does not have is counted on
 * its own, and is not stored twice.
 */

/** A stored memory, or its text alone. */
export type StoredMemory =
  | string
  | {
      text: string;
      type?: string;
      metadata?: unknown;
      created_at?: string;
      scope?: string;
      pinned?: boolean;
      reasoning?: string;
      expires_at?: string;
    };

export interface Form {
  text: string;
  type?: string;
  /** What a session summary holds besides its title. */
  content: string;
  day?: string;
  scope?: string;
  pinned: boolean;
  reasoning?: string;
  expires?: number;
}

/** JSON with the keys in one order. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function formOf(normalize: (text: string) => string, memory: StoredMemory, now: number): Form {
  const m = typeof memory === 'string' ? { text: memory } : memory;
  // `session_id` and `import_source` are added by an import: not content.
  const { session_id: _s, import_source: _i, ...rest } = (m.metadata ?? {}) as Record<string, unknown>;
  const at = m.created_at ? Date.parse(m.created_at) : NaN;
  const expires = m.expires_at ? Date.parse(m.expires_at) : NaN;
  return {
    text: normalize(m.text),
    type: m.type,
    content: Object.keys(rest).length > 0 ? stable(rest) : '',
    day: at <= now ? new Date(at).toISOString().slice(0, 10) : undefined,
    scope: m.scope === 'unspecified' ? undefined : m.scope,
    pinned: m.pinned === true,
    reasoning: m.reasoning ? wellFormed(m.reasoning) : undefined,
    expires: Number.isNaN(expires) ? undefined : expires,
  };
}

export function same(a: Form, b: Form): boolean {
  if (a.text !== b.text) return false;
  if (a.type && b.type && a.type !== b.type) return false;
  // Without a type it matches a summary too, whatever that one holds besides its title.
  if (a.type && b.type && (a.type === 'summary' || b.type === 'summary') && a.content !== b.content) return false;
  if ((a.type === 'episode' || b.type === 'episode') && a.day && b.day && a.day !== b.day) return false;
  return true;
}

/** True when `file` says something about the memory that `there` does not. */
export function addsTo(file: Form, there: Form): boolean {
  return (
    (file.pinned && !there.pinned) ||
    (file.scope !== undefined && file.scope !== there.scope) ||
    (file.reasoning !== undefined && file.reasoning !== there.reasoning) ||
    (file.expires !== undefined && file.expires !== there.expires)
  );
}

/** Memories by what makes them the same. */
export class Known<V extends { form: Form }> {
  private byText = new Map<string, V[]>();

  add(value: V): void {
    const list = this.byText.get(value.form.text);
    if (list) list.push(value);
    else this.byText.set(value.form.text, [value]);
  }

  find(form: Form): V[] {
    return (this.byText.get(form.text) ?? []).filter((v) => same(form, v.form));
  }
}
