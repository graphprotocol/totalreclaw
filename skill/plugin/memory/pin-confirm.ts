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

/** A confirmation counts only after a new message from the user. Unknown reads as not one. */
function isUserRun(ctx: unknown): boolean {
  const c = (ctx ?? {}) as { trigger?: unknown; sessionKey?: unknown; inputProvenance?: { kind?: unknown } };
  const kind = c.inputProvenance?.kind;
  return (
    c.trigger === 'user' &&
    !(typeof c.sessionKey === 'string' && /(^|:)subagent:/i.test(c.sessionKey)) &&
    (kind === undefined || kind === 'external_user')
  );
}

export class ConfirmationStore {
  private tokens = new Map<string, { category: string; issuedAt: number; turn: number; valueHash: Buffer }>();
  private turns = 0;
  private readonly salt = randomBytes(32);

  constructor(private clock: () => number = () => Date.now()) {}

  private hash(text: string | undefined): Buffer {
    const normalized = String(text ?? '').normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean).join(' ');
    return createHmac('sha256', this.salt).update(normalized, 'utf8').digest();
  }

  issue(category: string, subject: string): string {
    const token = randomBytes(8).toString('hex');
    this.tokens.set(token, {
      category, issuedAt: this.clock(), turn: this.turns, valueHash: this.hash(subject),
    });
    while (this.tokens.size > CONFIRM_TOKEN_MAX_LIVE) {
      const oldest = this.tokens.keys().next().value as string;
      this.tokens.delete(oldest);
    }
    return token;
  }

  /** An agent run started (`before_agent_start`, with its hook context). */
  noteRun(ctx: unknown): void {
    if (isUserRun(ctx)) this.noteUserTurn();
  }

  noteUserTurn(): void {
    this.turns++;
  }

  /** True when no user turn started since `token` was issued. */
  sameTurn(token: unknown): boolean {
    return typeof token === 'string' && this.tokens.get(token)?.turn === this.turns;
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
    confirm_token: store.issue(FORGET_CATEGORY, factId),
    next_step:
      'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
      'call memory_forget again with the same memory_id and this confirm_token.',
  };
}
