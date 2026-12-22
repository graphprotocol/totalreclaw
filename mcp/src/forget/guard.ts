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
import { ConfirmationStore } from '../pii.js';

export interface ForgottenEntry {
  id: string;
  text: string;
  embedding?: number[];
}

/** The core functions the guard uses (JSON in and out). */
export interface GuardCore {
  checkForgottenWrite(text: string, embeddingJson: string, entriesJson: string): string;
  forgetReleaseIds(text: string, embeddingJson: string, entriesJson: string): string;
  cleanSummary(blob: string, entriesJson: string): string;
  rowHits(blob: string, entriesJson: string): boolean;
}

export type WriteDecision = { decision: 'request' | 'note' | 'restates'; id?: string };

/** What this process forgot, in memory only. */
export class ForgottenList {
  private items = new Map<string, ForgottenEntry>();

  /** False when the id was already listed. */
  add(entry: ForgottenEntry): boolean {
    if (this.items.has(entry.id)) return false;
    this.items.set(entry.id, entry);
    return true;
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
): { blob: string; dropped: number } | null {
  if (entries.length === 0) return { blob, dropped: 0 };
  try {
    const cleaned = JSON.parse(core.cleanSummary(blob, JSON.stringify(entries))) as
      | { blob: string; dropped: string[] }
      | null;
    return cleaned && { blob: cleaned.blob, dropped: cleaned.dropped.length };
  } catch (err) {
    logCoreError('summary cleaning', err);
    return null;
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
): boolean {
  if (item.summaryBlob === undefined) return checkWrite(core, item.text, item.embedding, entries) !== null;
  try {
    if (decide(core, item.text, item.embedding, entries)) return true;
    return entries.length > 0 && core.rowHits(item.summaryBlob, JSON.stringify(entries));
  } catch (err) {
    logCoreError('summary check', err);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Explicit remember
// ---------------------------------------------------------------------------

export const RESTATES_CATEGORY = 'restates_forgotten';
export const RESTATES_MESSAGE = 'This restates something you asked me to forget. Store it anyway?';
export const RESTATES_NEXT_STEP =
  'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
  'call totalreclaw_remember again with the same text and this confirm_token.';
export const FORGET_NOTE_REASON =
  'This is a note about deleting a memory, so it was not stored. Forgetting needs no note.';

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
      /** Entries to remove from the list, once no later confirmation stops the write. */
      releaseIds: string[];
    };

/**
 * The explicit path. A confirmed text stays confirmed (a "grant") until it is
 * stored, so that a second confirmation on the same call (pinned `replaces`,
 * sensitive data) cannot make the two ask for ever.
 */
export class ForgottenGate {
  private grants = new Map<string, { ids: Set<string>; expires: number }>();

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

  check(text: string, embedding: number[] | null, confirmToken: unknown): ExplicitVerdict {
    const key = this.key(text);
    let grant = this.grants.get(key);
    if (grant && grant.expires <= this.now()) {
      this.grants.delete(key);
      grant = undefined;
    }
    let exemptIds = grant?.ids ?? new Set<string>();
    const all = this.list.entries();
    const found = checkWrite(this.core(), text, embedding, all.filter((e) => !exemptIds.has(e.id)));
    if (!found) return { kind: 'proceed', exemptIds, releaseIds: [] };

    if (found.decision === 'request') {
      console.error('[forget-guard] remember refused: deletion note');
      return {
        kind: 'stop',
        result: { stored: false, skipped: 'forget_note', reason: FORGET_NOTE_REASON },
      };
    }

    const refused =
      typeof confirmToken === 'string' && confirmToken !== ''
        ? this.store.redeem(confirmToken, RESTATES_CATEGORY, text)
        : 'no_token';
    if (refused === null) {
      console.error(`[forget-guard] remember storing after user confirmation (decision=${found.decision})`);
      exemptIds = new Set(all.map((e) => e.id));
      this.grants.set(key, { ids: exemptIds, expires: this.now() + 30 * 60 * 1000 });
      return { kind: 'proceed', exemptIds, releaseIds: this.releaseIds(found, text, embedding, all) };
    }

    console.error(`[forget-guard] remember: confirmation required (decision=${found.decision}, reason=${refused})`);
    return {
      kind: 'stop',
      result: {
        stored: false,
        confirmation_required: RESTATES_CATEGORY,
        fact_id: found.id ?? '',
        message: RESTATES_MESSAGE,
        confirm_token: this.store.issue(RESTATES_CATEGORY, text),
        next_step: RESTATES_NEXT_STEP,
      },
    };
  }

  /** A confirmed restatement releases its entry. A confirmed note keeps it. */
  private releaseIds(
    found: WriteDecision,
    text: string,
    embedding: number[] | null,
    entries: ForgottenEntry[],
  ): string[] {
    if (found.decision !== 'restates') return [];
    try {
      return JSON.parse(
        this.core().forgetReleaseIds(text, JSON.stringify(embedding), JSON.stringify(entries)),
      ) as string[];
    } catch (err) {
      logCoreError('release', err);
      return [];
    }
  }

  /** Call once the text is stored: its confirmation is used up. */
  stored(text: string): void {
    this.grants.delete(this.key(text));
  }

  clear(): void {
    this.grants.clear();
  }
}
