/**
 * Sensitive-data (PII / credential) screening for memory writes — PRD-04 DEP-4.
 *
 * Thin adapter over `@totalreclaw/core` `piiFilter`. Decision logic, category
 * tags and the user-facing block messages all live in core, so Hermes, the MCP
 * server and the enclave make identical decisions. Mirrors
 * `python/src/totalreclaw/pii.py` (Hermes 2.6.0).
 *
 * Semantics ("block-and-tell"):
 *   - automatic extraction stores a fact only when the decision is `allow`;
 *     `block` and `flag` are dropped (see {@link filterForAutoExtraction});
 *   - an explicit `totalreclaw_remember` stores `allow` and `flag`; for `block`
 *     it returns {@link sensitiveBlockNotice} instead of storing, unless the
 *     call carries `allow_sensitive=true` AND a `confirm_token` issued by an
 *     earlier block (see {@link screenExplicit} and {@link ConfirmationStore}).
 *
 * Logging rule: never log the screened text. Log the decision and category
 * only.
 *
 * If the core binding throws, {@link piiDecision} returns `flag` with category
 * `filter_error`: automatic extraction then drops the fact, while an explicit
 * remember still stores it (the user asked for it).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Tool parameter that overrides a `block` on an explicit remember. */
export const ALLOW_SENSITIVE_PARAM = 'allow_sensitive';
/** Category reported when the core filter itself is unavailable or failed. */
export const FILTER_ERROR_CATEGORY = 'filter_error';

export interface PiiDecision {
  decision: 'allow' | 'block' | 'flag';
  category?: string;
  message?: string;
}

/** Shape of the block-and-tell tool result. Key order matches Hermes. */
export interface SensitiveBlockNotice {
  stored: false;
  blocked: 'sensitive';
  category?: string;
  message?: string;
  override: typeof ALLOW_SENSITIVE_PARAM;
  confirm_token?: string;
  next_step?: string;
}

/** Same text Hermes ships (`pii.py` CONFIRM_NEXT_STEP). */
export const CONFIRM_NEXT_STEP =
  'Relay message to the user and wait for their answer. Only if they confirm ' +
  'in a later message, call totalreclaw_remember again with ' +
  'allow_sensitive=true and this confirm_token.';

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
  if (_filterOverride) return _filterOverride;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  return core.piiFilter;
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
    console.error(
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

function checkFields(m: MemoryFields): { decision: PiiDecision; blocked: BlockedField[] } {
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

// ── Confirmation tokens ──────────────────────────────────────────────────────

/** Confirmation tokens live this long (ms). Same as Hermes (30 minutes). */
export const CONFIRM_TOKEN_TTL_MS = 30 * 60 * 1000;
/**
 * A token cannot be redeemed sooner than this after issue (ms).
 *
 * Hermes counts completed conversation turns and rejects a redeem in the same
 * turn. The MCP server has no turn signal, so a minimum age stands in for it:
 * a model retrying inside its own tool loop is rejected, a user answering is
 * not. This is a weaker guard than Hermes' turn counter.
 */
export const CONFIRM_TOKEN_MIN_AGE_MS = 5 * 1000;
/** At most this many live tokens are kept; the oldest is dropped first. */
export const CONFIRM_TOKEN_MAX_LIVE = 32;

/**
 * Process-wide store of single-use confirmation tokens for sensitive writes.
 * A token records the category and a keyed hash of the normalized text it was
 * issued for, and is accepted only if it is known, unexpired, old enough, and
 * the category and value hash match. The plaintext value is never stored: only
 * an HMAC-SHA256 under a random per-process salt. A retry with a different
 * value (even in the same category) is rejected like an invalid token.
 *
 * Unlike Hermes, there is no conversation binding: MCP tool calls carry no
 * conversation id, so only value binding is possible here. Clock injectable.
 */
export class ConfirmationStore {
  private tokens = new Map<string, { category: string; issuedAt: number; valueHash: Buffer }>();
  /** Values the user confirmed that are not stored yet, with their end of life. */
  private answered = new Map<string, number>();
  private readonly salt = randomBytes(32);

  constructor(private clock: () => number = () => Date.now()) {}

  private hash(text: string | undefined): Buffer {
    const normalized = String(text ?? '').normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    return createHmac('sha256', this.salt).update(normalized, 'utf8').digest();
  }

  private answerKey(category: string | undefined, text?: string): string {
    return `${String(category)}:${this.hash(text).toString('hex')}`;
  }

  /** Changed by {@link clear}: a yes taken before it is not put back. */
  epoch = 0;

  /**
   * A yes stays until the value is stored, so that a second confirmation on the
   * same call (a pinned `replaces`) cannot make the two ask for ever.
   */
  keep(category: string | undefined, text?: string, until = this.clock() + CONFIRM_TOKEN_TTL_MS): void {
    this.answered.set(this.answerKey(category, text), until);
    while (this.answered.size > CONFIRM_TOKEN_MAX_LIVE) {
      this.answered.delete(this.answered.keys().next().value as string);
    }
  }

  /**
   * Take the yes out while a call uses it, so that no second copy or second call
   * passes on it. Returns how to put it back when nothing was sent.
   */
  take(category: string | undefined, text?: string): (() => void) | undefined {
    const key = this.answerKey(category, text);
    const until = this.answered.get(key) ?? 0;
    this.answered.delete(key);
    return until > this.clock() ? this.putBack(category, text, until) : undefined;
  }

  /** Keeps a yes later, unless the account changed meanwhile. */
  putBack(category: string | undefined, text?: string, until = this.clock() + CONFIRM_TOKEN_TTL_MS): () => void {
    const epoch = this.epoch;
    return () => {
      if (this.epoch === epoch) this.keep(category, text, until);
    };
  }

  /** Another account: no token and no yes of the old one counts. */
  clear(): void {
    this.epoch++;
    this.tokens.clear();
    this.answered.clear();
  }

  issue(category: string | undefined, text?: string): string {
    const token = randomBytes(8).toString('hex');
    this.tokens.set(token, { category: String(category), issuedAt: this.clock(), valueHash: this.hash(text) });
    while (this.tokens.size > CONFIRM_TOKEN_MAX_LIVE) {
      const oldest = this.tokens.keys().next().value as string;
      this.tokens.delete(oldest);
    }
    return token;
  }

  /** Returns `null` and consumes the token if valid, else the reject reason. */
  redeem(token: unknown, category: string | undefined, text?: string): string | null {
    if (typeof token !== 'string' || token === '') return 'no_token';
    const entry = this.tokens.get(token);
    if (!entry) return 'unknown_token';
    const age = this.clock() - entry.issuedAt;
    if (age >= CONFIRM_TOKEN_TTL_MS) {
      this.tokens.delete(token);
      return 'expired';
    }
    if (age < CONFIRM_TOKEN_MIN_AGE_MS) return 'too_soon';
    if (entry.category !== String(category)) return 'category_mismatch';
    if (!timingSafeEqual(entry.valueHash, this.hash(text))) return 'value_mismatch';
    this.tokens.delete(token);
    return null;
  }
}

/** Shared by every tool call (the server is one process). */
export const confirmations = new ConfirmationStore();

/** Block-and-tell tool result. `confirm_token` / `next_step` only with a token. */
export function sensitiveBlockNotice(d: PiiDecision, confirmToken?: string): SensitiveBlockNotice {
  const notice: SensitiveBlockNotice = {
    stored: false,
    blocked: 'sensitive',
    category: d.category,
    message: d.message,
    override: ALLOW_SENSITIVE_PARAM,
  };
  if (confirmToken !== undefined) {
    notice.confirm_token = confirmToken;
    notice.next_step = CONFIRM_NEXT_STEP;
  }
  return notice;
}

/**
 * Gate for one explicit remember: its text and what is stored with it. Returns
 * the decision and a notice to return instead of storing, or `notice: null`
 * when the write may proceed. `allowSensitive` overrides a block only with a
 * valid `confirmToken`. The token covers the blocked fields: a harmless one can
 * change. With `keepAnswer`, a passing call gets `putBack`: the caller runs it
 * when nothing was sent, and the confirmed value passes once more.
 */
export function screenExplicit(
  memory: string | MemoryFields,
  allowSensitive: boolean,
  confirmToken?: unknown,
  store: ConfirmationStore = confirmations,
  keepAnswer = false,
): { decision: PiiDecision; notice: SensitiveBlockNotice | null; putBack?: () => void } {
  const m = typeof memory === 'string' ? { text: memory } : memory;
  const { decision, blocked } = checkFields(m);
  if (blocked.length > 0) {
    const text = blocked.map((b) => b.field).join('\n');
    const names = blocked.map((b) => b.name);
    try {
      const kept = allowSensitive && keepAnswer ? store.take(decision.category, text) : undefined;
      if (kept) {
        console.error(`[pii] remember storing sensitive text on an earlier confirmation (category=${decision.category})`);
        return { decision, notice: null, putBack: kept };
      }
      if (allowSensitive) {
        const reason = store.redeem(confirmToken, decision.category, text);
        if (reason === null) {
          console.error(`[pii] remember storing sensitive text on explicit request (category=${decision.category})`);
          return { decision, notice: null, ...(keepAnswer ? { putBack: store.putBack(decision.category, text) } : {}) };
        }
        console.error(`[pii] remember blocked: allow_sensitive without a valid confirmation (reason=${reason}, category=${decision.category})`);
      } else {
        console.error(`[pii] remember blocked: sensitive text (category=${decision.category})`);
      }
      const notice = sensitiveBlockNotice(decision, store.issue(decision.category, text));
      if (names.some((n) => n !== 'text')) notice.next_step = `${notice.next_step} ${fieldsNextStep(names)}`;
      return { decision, notice };
    } catch (err) {
      // Fail closed: never store, never throw.
      console.error(`[pii] remember blocked: confirmation store error (${err instanceof Error ? err.name : 'error'})`);
      return { decision, notice: sensitiveBlockNotice(decision) };
    }
  }
  if (decision.decision !== 'allow') {
    console.error(`[pii] remember storing flagged text on explicit request (category=${decision.category})`);
  }
  return { decision, notice: null };
}

/**
 * Gate for a summary the host sends (`totalreclaw_debrief`). The text gets the
 * usual question, also when only the text read together with the entries holds
 * a value. A list entry (outcome, file name, …) that is not `allow` is removed
 * on its own, and so is a blocked `session_id`: one file name does not cost the
 * whole summary. `failed`: the filter itself did not run on an entry, or on the
 * text read together with the entries, so the caller stores nothing rather than
 * a summary without its lists. `categories`: what was left out.
 */
export function screenDebrief(
  text: string,
  metadata: Record<string, unknown>,
  allowSensitive: boolean,
  confirmToken?: unknown,
  store: ConfirmationStore = confirmations,
): {
  notice: SensitiveBlockNotice | null;
  metadata: Record<string, unknown>;
  removed: number;
  categories: string[];
  failed: boolean;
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
  }
  const { notice } = screenExplicit({ text, withEntries }, allowSensitive, confirmToken, store);
  if (notice?.next_step) {
    notice.next_step = notice.next_step.replace('totalreclaw_remember', 'totalreclaw_debrief');
  }
  if (removed > 0) console.error(`[pii] debrief: removed ${removed} sensitive part(s) of a summary`);
  return { notice, metadata: cleaned, removed, categories: [...categories], failed };
}

/**
 * The same gate for one item of the older `facts[]` form: the result entry to
 * report, or `null` when the item may be stored. `index` is its place in `sent`.
 */
export function blockedDebriefItem(
  text: string,
  sent: unknown[],
  allowSensitive: boolean,
  confirmToken?: unknown,
): ({ success: false; fact_id: string; index: number } & SensitiveBlockNotice) | null {
  const { notice } = screenDebrief(text, {}, allowSensitive, confirmToken);
  if (!notice) return null;
  // The other items are stored, so they are not sent again.
  if (notice.next_step) notice.next_step += ' Send only this item in facts.';
  const index = sent.findIndex((s) => String((s as { text?: unknown } | null)?.text).startsWith(text));
  return { success: false, fact_id: '', index, ...notice };
}

/**
 * Gate for automatic extraction: keep only items whose text and reason are
 * `allow` (the poller stores no entities). Returns the kept
 * items and the categories of the dropped ones (for logging).
 */
export function filterForAutoExtraction<T extends { text: string; reasoning?: unknown }>(
  items: T[],
): { kept: T[]; droppedCategories: string[] } {
  const kept: T[] = [];
  const droppedCategories: string[] = [];
  for (const item of items) {
    const d = memoryDecision({ text: String(item.text ?? ''), reasoning: item.reasoning });
    if (d.decision === 'allow') {
      kept.push(item);
    } else {
      droppedCategories.push(String(d.category));
    }
  }
  if (droppedCategories.length > 0) {
    console.error(`[pii] auto-extraction dropped ${droppedCategories.length} fact(s) (categories=${droppedCategories.join(',')})`);
  }
  return { kept, droppedCategories };
}
