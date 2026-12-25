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
 * 30 minutes and cannot be redeemed sooner than 5 seconds after issue. It
 * counts only after a new message of the one who was asked, so a model
 * retrying inside its own tool loop is rejected.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CONFIRM_TOKEN_TTL_MS = 30 * 60 * 1000;
export const CONFIRM_TOKEN_MIN_AGE_MS = 5 * 1000;
export const CONFIRM_TOKEN_MAX_LIVE = 32;

export const PIN_REPLACE_MESSAGE = 'This memory was not stored yet. This memory is pinned. Replace it anyway?';
const CATEGORY = 'pinned_replace';

/**
 * The chat a tool call runs in: the session key that its messages carry. The
 * key in the tool's context can differ (OpenClaw 2026.6.11, direct chats), so
 * the run's hooks are asked first, by session id.
 */
/** `sender`: who the host says the turn of this call is from. */
const chats = new AsyncLocalStorage<{ chat?: string; sender?: string }>();
const runKeys = new Map<string, string>();
/** A tool context's key -> the key its messages carry, where the two differ. */
const aliases = new Map<string, string>();
/** A sub-agent's session -> the session that started it. */
const parents = new Map<string, string>();
const RUN_KEYS_MAX = 256;
const PARENT_DEPTH = 8;

function keep(map: Map<string, string>, key: string, value: string): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > RUN_KEYS_MAX) map.delete(map.keys().next().value as string);
}

type RunContext = { sessionId?: unknown; sessionKey?: unknown; requesterSenderId?: unknown } | undefined;

/** `before_prompt_build`: which session key a run belongs to. */
export function noteRun(ctx: unknown): void {
  const { sessionId, sessionKey } = (ctx as RunContext) ?? {};
  if (typeof sessionId !== 'string' || typeof sessionKey !== 'string' || !sessionId || !sessionKey) return;
  keep(runKeys, sessionId, sessionKey);
}

/** `subagent_spawned`: what a sub-agent asks, the user of its parent answers. */
export function noteSpawn(event: unknown, ctx: unknown): void {
  const child = (ctx as { childSessionKey?: unknown })?.childSessionKey
    ?? (event as { childSessionKey?: unknown })?.childSessionKey;
  const parent = (ctx as { requesterSessionKey?: unknown })?.requesterSessionKey;
  if (typeof child === 'string' && typeof parent === 'string' && child && parent) keep(parents, child, parent);
}

/** Run a tool call in the chat that its context names. */
export function inChat<T>(ctx: unknown, run: () => T): T {
  const { sessionId, sessionKey, requesterSenderId } = (ctx as RunContext) ?? {};
  const hookKey = typeof sessionId === 'string' ? runKeys.get(sessionId) : undefined;
  if (hookKey && typeof sessionKey === 'string' && sessionKey !== hookKey) keep(aliases, sessionKey, hookKey);
  const chat = hookKey ?? (typeof sessionKey === 'string' ? sessionKey : undefined);
  const sender = typeof requesterSenderId === 'string' ? requesterSenderId.trim() : '';
  return chats.run({ chat, ...(sender ? { sender } : {}) }, run);
}

/**
 * Who wrote a message. In a group the host gives the group's address as the
 * sender, so only the sender id tells the members apart: `null` without one,
 * and then the message is nobody's answer.
 */
export function authorOf(from: string, senderId: unknown, sessionKey: unknown): string | null {
  const id = String(senderId ?? '').trim();
  if (id) return id;
  return [from, String(sessionKey ?? '')].some((a) => /(^|:)(group|channel):/.test(a)) ? null : from;
}

export class ConfirmationStore {
  private tokens = new Map<string, {
    category: string; issuedAt: number; turn: number; speaker: string | null; chat: string | undefined; valueHash: Buffer;
  }>();
  /** Per chat that ever had a message: its newest sender, and each sender's newest turn. */
  private heard = new Map<string, { speaker: string; turns: Map<string, number> }>();
  /** Each sender's newest turn among the messages without a session key. */
  private unplaced = new Map<string, number>();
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

  /**
   * A yes stays until the value is stored, so that a second question on the same
   * call cannot make the two ask for ever (#1095). Returns how to keep it.
   */
  putBack(subject: string, until = this.clock() + CONFIRM_TOKEN_TTL_MS): () => void {
    return () => {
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

  /** The sender that the host names for this call, if messages of that one are known. */
  private get named(): string | undefined {
    const sender = chats.getStore()?.sender;
    return sender ? [...this.lastTurn.keys()].find((who) => who.endsWith(`\n${sender}`)) : undefined;
  }

  /**
   * The chat of this call, if messages are known by its key; else it is nobody's
   * in particular. Also when its sender never wrote under that key (one session
   * for all chats, OpenClaw 2026.6.11: only web chat's messages carry it).
   */
  private get askingChat(): string | undefined {
    let chat = chats.getStore()?.chat;
    const { named } = this;
    for (let depth = 0; chat !== undefined && depth < PARENT_DEPTH; depth++) {
      const of = this.heard.get(chat);
      if (of) return named === undefined || of.turns.has(named) ? chat : undefined;
      chat = aliases.get(chat) ?? parents.get(chat);
    }
    return undefined;
  }

  issue(category: string, subject: string, speaker: string | null = this.currentSpeaker): string {
    const token = randomBytes(8).toString('hex');
    this.tokens.set(token, {
      category, issuedAt: this.clock(), turn: this.turns, speaker, chat: this.askingChat, valueHash: this.hash(subject),
    });
    while (this.tokens.size > CONFIRM_TOKEN_MAX_LIVE) {
      const oldest = this.tokens.keys().next().value as string;
      this.tokens.delete(oldest);
    }
    return token;
  }

  /** A confirmation counts only after a new message from the user (`message_received`). */
  noteUserTurn(speaker = '', chat?: string): void {
    this.turns++;
    this.speaker = speaker;
    this.lastTurn.set(speaker, this.turns);
    if (!chat) {
      this.unplaced.set(speaker, this.turns);
      return;
    }
    const of = this.heard.get(chat) ?? { speaker, turns: new Map<string, number>() };
    of.speaker = speaker;
    of.turns.set(speaker, this.turns);
    this.heard.set(chat, of);
  }

  /**
   * True when the speaker of the turn that asked has sent nothing in that chat
   * since `token` was issued: another person's message, or one in another chat,
   * is not their answer.
   */
  sameTurn(token: unknown): boolean {
    const entry = typeof token === 'string' ? this.tokens.get(token) : undefined;
    if (!entry) return false;
    let last = this.turns;
    if (entry.speaker !== null) {
      // Someone who never wrote in that chat could not answer there: any chat then.
      const here = entry.chat === undefined ? undefined : this.heard.get(entry.chat)?.turns.get(entry.speaker);
      last = here === undefined
        ? this.lastTurn.get(entry.speaker) ?? 0
        : Math.max(here, this.unplaced.get(entry.speaker) ?? 0);
    }
    return last <= entry.turn;
  }

  /** Who this call comes from: the sender the host names, else that of the chat's newest message. */
  get currentSpeaker(): string | null {
    const chat = this.askingChat;
    return this.named ?? (chat === undefined ? this.speaker : this.heard.get(chat)!.speaker);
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
 * old, after a new user turn), else the fields to return. Call only once the
 * target is known pinned. `speaker` is who the call came from.
 */
export function pinReplaceConfirmation(
  factId: string,
  newText: string,
  token: unknown,
  store: ConfirmationStore = pinConfirmations,
  speaker: string | null = store.currentSpeaker,
): PinConfirmationFields | null {
  const subject = `${factId}|${newText}`;
  const earlier = store.speakerOf(token);
  if (
    typeof token === 'string' && token !== '' && !store.sameTurn(token)
    && store.redeem(token, CATEGORY, subject) === null
  ) {
    return null;
  }
  return {
    confirmation_required: CATEGORY,
    message: PIN_REPLACE_MESSAGE,
    // Asked again: it stays the question of the one who was asked first.
    confirm_token: store.issue(CATEGORY, subject, earlier === undefined ? speaker : earlier),
    next_step:
      'Relay message to the user and wait for their answer. Only if they confirm in a later message, ' +
      'call memory_save again with the same arguments and this confirm_token.',
  };
}

export const PIN_FORGET_MESSAGE = 'Nothing was removed yet. This memory is pinned. Forget it anyway?';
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
