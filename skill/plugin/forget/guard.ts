// GENERATED from mcp/src/forget/guard.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * Write guard for facts this process forgot (#934, spec
 * `docs/specs/totalreclaw/complete-forget.md` section 5, the MCP row).
 *
 * `remember`, both `totalreclaw_debrief` branches and the trajectory poller ask
 * core `check_forgotten_write` before they store. The list of forgotten facts is
 * in memory only: after a restart only the deletion-note rule (`request`) still
 * works (documented as a Known Gap). No fact text is logged here.
 *
 * A core error stores a fact and logs a reason code: it can only come from
 * malformed input of our own, and a damaged list must not stop all saving.
 * A summary is not stored then, the same as in Hermes.
 */

import { createHash } from 'node:crypto';
import { ConfirmationStore } from './shims.js';

export interface ForgottenEntry {
  id: string;
  text: string;
  embedding?: number[];
  /** When it was forgotten, or last asked about (epoch seconds). */
  at?: number;
  /** For core: every mention of it counts, not only a restatement. Set by `strictSince`, never saved. */
  strict?: boolean;
}

/** The core functions the guard uses (JSON in and out). */
export interface GuardCore {
  checkForgottenWrite(text: string, embeddingJson: string, entriesJson: string): string;
  cleanSummary(blob: string, entriesJson: string): string;
  rowHits(blob: string, entriesJson: string): boolean;
}

export type WriteDecision = { decision: 'request' | 'note' | 'restates'; id?: string };

/**
 * An entry in the form core reads. Core refuses the whole list over one text
 * with half a character, or one vector with a non-number.
 */
export function readable(entry: ForgottenEntry): ForgottenEntry {
  const { id, embedding } = entry;
  // Dropped, not replaced: the text then still matches the same words typed again.
  const text = entry.text.replace(/\p{Surrogate}/gu, '');
  return Array.isArray(embedding) && embedding.every((v) => Number.isFinite(v)) ? { id, text, embedding } : { id, text };
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** How long before the last message a forget still belongs to the conversation. */
export const CONVERSATION_SLACK_S = 24 * 3600;

/**
 * From when on a forget belongs to this conversation (epoch seconds): its first
 * message, or the day before its last one (`saidAt`, now when not known).
 * The same rule as Hermes (`conversation_since`).
 */
export function conversationSince(times: ReadonlyArray<number> = [], saidAt: number = nowSeconds()): number {
  return times.filter(Number.isFinite).reduce((a, b) => Math.min(a, b), saidAt - CONVERSATION_SLACK_S);
}

/**
 * The entries, with those forgotten or asked about since `since` marked
 * `strict`. For session summaries only: an extracted fact that shares words
 * with a forgotten one can be a new value or about somebody else.
 */
export function strictSince(entries: ForgottenEntry[], since: number | undefined): ForgottenEntry[] {
  // No conversation (an explicit save, an import): nothing is strict.
  if (since === undefined) return entries;
  return entries.map((e) => ((e.at ?? 0) >= since ? { ...e, strict: true } : e));
}

/** What this process forgot, in memory only. */
export class ForgottenList {
  private items = new Map<string, ForgottenEntry>();

  /** False when the id was already listed. */
  add(entry: ForgottenEntry): boolean {
    if (this.items.has(entry.id)) return false;
    this.items.set(entry.id, { ...readable(entry), at: entry.at ?? nowSeconds() });
    return true;
  }

  /**
   * The user was just asked whether to store these again: this conversation is
   * about them. An entry released meanwhile stays released.
   */
  askedAbout(ids: readonly string[]): void {
    for (const id of ids) {
      const entry = this.items.get(id);
      if (entry) this.items.set(id, { ...entry, at: nowSeconds() });
    }
  }

  get(id: string): ForgottenEntry | undefined {
    return this.items.get(id);
  }

  remove(id: string): void {
    this.items.delete(id);
  }

  entries(): ForgottenEntry[] {
    return [...this.items.values()];
  }

  get size(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }
}

function logCoreError(what: string, err: unknown): void {
  console.error(`[forget-guard] ${what} failed (reason=core_error, ${err instanceof Error ? err.name : 'error'})`);
}

function decide(
  core: GuardCore,
  text: string,
  embedding: number[] | null,
  entries: ForgottenEntry[],
): WriteDecision | null {
  return JSON.parse(
    core.checkForgottenWrite(text, JSON.stringify(embedding), JSON.stringify(entries)),
  ) as WriteDecision | null;
}

/** For a fact: a core error reads as "no hit". */
export function checkWrite(
  core: GuardCore,
  text: string,
  embedding: number[] | null,
  entries: ForgottenEntry[],
): WriteDecision | null {
  try {
    return decide(core, text, embedding, entries);
  } catch (err) {
    logCoreError('write check', err);
    return null;
  }
}

/**
 * A new summary goes through `clean_summary` before it is stored.
 * `null` means it is not stored: nothing of it is left, or core failed.
 */
export function cleanNewSummary(
  core: GuardCore,
  blob: string,
  entries: ForgottenEntry[],
  since?: number,
): { blob: string; dropped: number } | null {
  if (entries.length === 0) return { blob, dropped: 0 };
  try {
    const cleaned = JSON.parse(core.cleanSummary(blob, JSON.stringify(strictSince(entries, since)))) as
      | { blob: string; dropped: string[] }
      | null;
    return cleaned && { blob: cleaned.blob, dropped: cleaned.dropped.length };
  } catch (err) {
    logCoreError('summary cleaning', err);
    return null;
  }
}

/**
 * True when a row that copies a stored one (pin, retype) states something
 * forgotten: the same test as the sweep uses on the vault. A core error reads
 * as a hit, because a copy that is not written loses nothing.
 */
export function copiesForgotten(core: GuardCore, blob: string, entries: ForgottenEntry[]): boolean {
  if (entries.length === 0) return false;
  try {
    return core.rowHits(blob, JSON.stringify(entries));
  } catch (err) {
    logCoreError('copy check', err);
    return true;
  }
}

/**
 * The check right before submit for an automatic write: true means drop it.
 * A summary is also checked in every string it holds (`row_hits`).
 */
export function mustDrop(
  core: GuardCore,
  item: { text: string; embedding: number[] | null; summaryBlob?: string },
  entries: ForgottenEntry[],
  since?: number,
): boolean {
  if (item.summaryBlob === undefined) return checkWrite(core, item.text, item.embedding, entries) !== null;
  try {
    const strict = strictSince(entries, since);
    if (decide(core, item.text, item.embedding, strict)) return true;
    return entries.length > 0 && core.rowHits(item.summaryBlob, JSON.stringify(strict));
  } catch (err) {
    logCoreError('summary check', err);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Explicit remember
// ---------------------------------------------------------------------------

export const RESTATES_CATEGORY = 'restates_forgotten';
export const RESTATES_MESSAGE = 'This memory was not stored yet. This restates something you asked me to forget. Store it anyway?';
export const RESTATES_NEXT_STEP =
  'Relay message to the user, with the texts in restates, and wait for their answer. Only if they ' +
  'confirm in a later message, call totalreclaw_remember again with the same text and this confirm_token.';
export const FORGET_NOTE_REASON =
  'This is a note about deleting a memory, so it was not stored. Forgetting needs no note.';
/** Confirmed texts kept at once, like the confirmation tokens. */
const MAX_GRANTS = 32;
/** Most entries one question names. With more, only the one it asks about. */
const MAX_NAMED = 3;

/**
 * May a forget of `id` go on? A memory that is not active any more counts only
 * when this process forgot it before: then what is left is removed.
 */
export function mayForget(lookup: 'exists' | 'missing' | 'inactive', list: ForgottenList, id: string): boolean {
  return lookup === 'exists' || list.get(id) !== undefined;
}

/**
 * Same token class as the pinned-memory and sensitive-data confirmations
 * (5 seconds minimum age: MCP has no notion of user turns).
 */
export const forgottenConfirmations = new ConfirmationStore();

export type ExplicitVerdict =
  | { kind: 'stop'; result: Record<string, unknown> }
  | {
      kind: 'proceed';
      /** Entries the user said yes to: the check before submit skips them. */
      exemptIds: Set<string>;
      /** Entries to take off the list once the text is stored: the ones the user was shown. */
      releaseIds: string[];
    };

/**
 * The explicit path. A confirmed text stays confirmed (a "grant") until it is
 * stored, so that a second confirmation on the same call (pinned `replaces`,
 * sensitive data) cannot make the two ask for ever.
 */
export class ForgottenGate {
  private grants = new Map<string, { ids: Set<string>; releaseIds: string[]; expires: number }>();
  /** What each question asked about, by its token. */
  private asked = new Map<string, { exempt: string[]; release: string[] }>();

  constructor(
    private readonly list: ForgottenList,
    private readonly core: () => GuardCore,
    private readonly store: ConfirmationStore = forgottenConfirmations,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private key(text: string): string {
    const normalized = text.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    return createHash('sha256').update(normalized, 'utf8').digest('hex');
  }

  /** What a yes is bound to: the text, and the reason stored with it. */
  private subject(text: string, reasoning?: string): string {
    return reasoning ? `${text}\n\n${reasoning}` : text;
  }

  get grantCount(): number {
    return this.grants.size;
  }

  check(
    text: string,
    embedding: number[] | null,
    confirmToken: unknown,
    reasoning?: string,
  ): ExplicitVerdict {
    const subject = this.subject(text, reasoning);
    const key = this.key(subject);
    let grant = this.grants.get(key);
    if (grant && grant.expires <= this.now()) {
      this.grants.delete(key);
      grant = undefined;
    }
    let exemptIds = grant?.ids ?? new Set<string>();
    let releaseIds = grant?.releaseIds ?? [];
    const all = this.list.entries();
    let open = all.filter((e) => !exemptIds.has(e.id));
    // The reason is stored with the fact, so it is checked like the text.
    const check = () =>
      checkWrite(this.core(), text, embedding, open) ??
      (reasoning ? checkWrite(this.core(), reasoning, null, open) : null);
    let found = check();
    if (!found) return { kind: 'proceed', exemptIds, releaseIds };

    if (found.decision === 'request') {
      console.error('[forget-guard] remember refused: deletion note');
      return {
        kind: 'stop',
        result: { stored: false, skipped: 'forget_note', reason: FORGET_NOTE_REASON },
      };
    }

    let refused: string | null = 'no_token';
    if (typeof confirmToken === 'string' && confirmToken !== '') {
      refused = this.store.redeem(confirmToken, RESTATES_CATEGORY, subject);
      const question = this.asked.get(confirmToken);
      if (refused === null && question) {
        this.asked.delete(confirmToken);
        console.error(`[forget-guard] remember: user confirmed (decision=${found.decision})`);
        exemptIds = new Set([...exemptIds, ...question.exempt]);
        releaseIds = [...new Set([...releaseIds, ...question.release])];
        this.put(this.grants, key, { ids: exemptIds, releaseIds, expires: this.now() + 30 * 60 * 1000 });
        // Something forgotten since the question is asked about on its own.
        open = all.filter((e) => !exemptIds.has(e.id));
        found = check();
        if (!found) return { kind: 'proceed', exemptIds, releaseIds };
      }
    }

    console.error(`[forget-guard] remember: confirmation required (decision=${found.decision}, reason=${refused})`);
    const named = this.named(found, text, embedding, reasoning, open);
    this.list.askedAbout(named.map((e) => e.id));
    const token = this.store.issue(RESTATES_CATEGORY, subject);
    this.put(this.asked, token, { exempt: all.map((e) => e.id), release: named.map((e) => e.id) });
    return {
      kind: 'stop',
      result: {
        stored: false,
        confirmation_required: RESTATES_CATEGORY,
        fact_id: found.id ?? '',
        ...(named.length > 0 ? { restates: named.map((e) => ({ fact_id: e.id, text: e.text })) } : {}),
        message: RESTATES_MESSAGE,
        confirm_token: token,
        next_step: RESTATES_NEXT_STEP,
      },
    };
  }

  /**
   * The entries the text, or one of its lines and sentences, restates. A
   * mention never counts, and a note quoting an entry releases nothing.
   */
  private named(
    found: WriteDecision,
    text: string,
    embedding: number[] | null,
    reasoning: string | undefined,
    open: ForgottenEntry[],
  ): ForgottenEntry[] {
    const restates = (value: string, vector: number[] | null, entry: ForgottenEntry) =>
      checkWrite(this.core(), value, vector, [entry])?.decision === 'restates';
    const all = open.filter(
      (e) => restates(text, embedding, e) || (!!reasoning && restates(reasoning, null, e)),
    );
    return all.length > MAX_NAMED ? all.filter((e) => e.id === found.id) : all;
  }

  private put<V>(map: Map<string, V>, key: string, value: V): void {
    map.set(key, value);
    while (map.size > MAX_GRANTS) map.delete(map.keys().next().value as string);
  }

  /** Call once the text is stored: its confirmation is used up. */
  stored(text: string, reasoning?: string): void {
    this.grants.delete(this.key(this.subject(text, reasoning)));
  }

  clear(): void {
    this.grants.clear();
    this.asked.clear();
  }
}
