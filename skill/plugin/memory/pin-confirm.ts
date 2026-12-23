/**
 * Confirmation step before `memory_save` replaces a user-pinned fact
 * (internal#778 flow, same contract as MCP `pin-confirm.ts`).
 *
 * `memory_save` with `replaces=<id>` on a pinned fact changes nothing and
 * returns `confirmation_required` with a `confirm_token`. The replace happens
 * only when the agent calls again with the same arguments and the token, after
 * asking the user. A token is single use, bound to the fact id AND the new
 * text (a token for text A is refused for text B, as MCP binds
 * `${replacesId}|${newText}`), expires after
 * 30 minutes and cannot be redeemed sooner than 5 seconds after issue (a model
 * retrying inside its own tool loop is rejected, a user answering is not; a
 * weaker guard than a turn counter, as in MCP).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CONFIRM_TOKEN_TTL_MS = 30 * 60 * 1000;
export const CONFIRM_TOKEN_MIN_AGE_MS = 5 * 1000;
export const CONFIRM_TOKEN_MAX_LIVE = 32;

export const PIN_REPLACE_MESSAGE = 'This memory is pinned. Replace it anyway?';
const CATEGORY = 'pinned_replace';

export class ConfirmationStore {
  private tokens = new Map<string, {
    category: string; issuedAt: number; turn: number; speaker: string | null; valueHash: Buffer;
  }>();
  /** Values the user confirmed that are not stored yet, with their end of life. */
  private answered = new Map<string, number>();
  private turns = 0;
  private speaker: string | null = null;
  private lastTurn = new Map<string, number>();
  private readonly salt = randomBytes(32);

  constructor(private clock: () => number = () => Date.now()) {}

  private hash(text: string | undefined): Buffer {
    const normalized = String(text ?? '').normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    return createHmac('sha256', this.salt).update(normalized, 'utf8').digest();
  }

  /** Changed by {@link clear}: a yes taken before it is not put back. */
  private epoch = 0;

  /**
   * A yes stays until the value is stored, so that a second question on the same
   * call cannot make the two ask for ever (#1095). Returns how to keep it.
   */
  putBack(subject: string, until = this.clock() + CONFIRM_TOKEN_TTL_MS): () => void {
    const epoch = this.epoch;
    return () => {
      if (this.epoch !== epoch) return;
      this.answered.set(this.hash(subject).toString('hex'), until);
      while (this.answered.size > CONFIRM_TOKEN_MAX_LIVE) {
        this.answered.delete(this.answered.keys().next().value as string);
      }
    };
  }

  /**
   * Take the yes out while a call uses it, so that no second call passes on it.
   * Returns how to put it back.
   */
  take(subject: string): (() => void) | undefined {
    const key = this.hash(subject).toString('hex');
    const until = this.answered.get(key) ?? 0;
    this.answered.delete(key);
    return until > this.clock() ? this.putBack(subject, until) : undefined;
  }

  /** Another account: no token and no yes of the old one counts. */
  clear(): void {
    this.epoch++;
    this.tokens.clear();
    this.answered.clear();
  }

  issue(category: string, subject: string, speaker: string | null = this.speaker): string {
    const token = randomBytes(8).toString('hex');
    this.tokens.set(token, {
      category, issuedAt: this.clock(), turn: this.turns, speaker, valueHash: this.hash(subject),
    });
    while (this.tokens.size > CONFIRM_TOKEN_MAX_LIVE) {
      const oldest = this.tokens.keys().next().value as string;
      this.tokens.delete(oldest);
    }
    return token;
  }

  /** A confirmation counts only after a new message from the user (`message_received`). */
  noteUserTurn(speaker = ''): void {
    this.turns++;
    this.speaker = speaker;
    this.lastTurn.set(speaker, this.turns);
  }

  /**
   * True when the speaker of the turn that asked has sent nothing since
   * `token` was issued: another person's message is not their answer.
   */
  sameTurn(token: unknown): boolean {
    const entry = typeof token === 'string' ? this.tokens.get(token) : undefined;
    if (!entry) return false;
    const last = entry.speaker === null ? this.turns : this.lastTurn.get(entry.speaker) ?? 0;
    return last <= entry.turn;
  }

  /** The sender of the newest user turn: who a call made now comes from. */
  get currentSpeaker(): string | null {
    return this.speaker;
  }

  /** Give an issued `token` to the one who asked. */
  bind(token: unknown, speaker: string | null): void {
    const entry = typeof token === 'string' ? this.tokens.get(token) : undefined;
    if (entry) entry.speaker = speaker;
  }

  /** Whose question `token` was; `undefined` for an unknown token. */
  speakerOf(token: unknown): string | null | undefined {
    return typeof token === 'string' ? this.tokens.get(token)?.speaker : undefined;
  }

  /** `null` (token consumed) if valid, else the reject reason. */
  redeem(token: unknown, category: string, subject: string): string | null {
    if (typeof token !== 'string' || token === '') return 'no_token';
    const entry = this.tokens.get(token);
    if (!entry) return 'unknown_token';
    const age = this.clock() - entry.issuedAt;
    if (age >= CONFIRM_TOKEN_TTL_MS) {
      this.tokens.delete(token);
      return 'expired';
    }
    if (age < CONFIRM_TOKEN_MIN_AGE_MS) return 'too_soon';
    if (entry.category !== category) return 'category_mismatch';
    if (!timingSafeEqual(entry.valueHash, this.hash(subject))) return 'value_mismatch';
    this.tokens.delete(token);
    return null;
  }
}

/** Process-wide store (one plugin process). */
export const pinConfirmations = new ConfirmationStore();

export interface PinConfirmationFields {
  confirmation_required: string;
  message: string;
  confirm_token: string;
  next_step: string;
}

/**
 * `null` when the replace may proceed (a valid token at least the minimum age
 * old), else the fields to return. Call only once the target is known pinned.
 */
export function pinReplaceConfirmation(
  factId: string,
  newText: string,
  token: unknown,
  store: ConfirmationStore = pinConfirmations,
): PinConfirmationFields | null {
  const subject = `${factId}|${newText}`;
  if (typeof token === 'string' && token !== '' && store.redeem(token, CATEGORY, subject) === null) return null;
  return {
    confirmation_required: CATEGORY,
    message: PIN_REPLACE_MESSAGE,
    confirm_token: store.issue(CATEGORY, subject),
    next_step:
      'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
      'call memory_save again with the same arguments and this confirm_token.',
  };
}

export const PIN_FORGET_MESSAGE = 'This memory is pinned. Forget it anyway?';
const FORGET_CATEGORY = 'pinned_forget';

/**
 * Like {@link pinReplaceConfirmation}, for a forget: the token also counts only
 * after a new user turn. The count is per process.
 */
export function pinForgetConfirmation(
  factId: string,
  token: unknown,
  store: ConfirmationStore = pinConfirmations,
): PinConfirmationFields | null {
  if (
    typeof token === 'string' && token !== '' && !store.sameTurn(token)
    && store.redeem(token, FORGET_CATEGORY, factId) === null
  ) {
    return null;
  }
  return {
    confirmation_required: FORGET_CATEGORY,
    message: PIN_FORGET_MESSAGE,
    // Asked again: it stays the question of the one who was asked first.
    confirm_token: store.issue(FORGET_CATEGORY, factId, store.speakerOf(token)),
    next_step:
      'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
      'call memory_forget again with the same memory_id and this confirm_token.',
  };
}
