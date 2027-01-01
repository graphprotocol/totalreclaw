/**
 * The relay answers HTTP 426 with `client_unsupported` to a client that is too
 * old for it. Then every memory surface says so: a refused read must never look
 * like an empty vault. It is asked again after an hour. A passing request ends
 * the state for its own path at once: the relay can refuse writes only, and a
 * read that passes must not make the client try them again.
 */
export const TOO_OLD =
  'This version of TotalReclaw is too old. Update it to use your memory; nothing new is saved until then. ' +
  'Run `openclaw plugins update totalreclaw`, then restart OpenClaw.';

/** The relay's 400 for one write that it cannot take; the client works on. */
export const TOO_LARGE =
  'This memory was not stored: it is too large to send. Save it as several shorter memories.';
export const UNREADABLE_WRITE = 'This memory was not stored: the service could not read what was sent.';

/** The write was refused for what it holds: it was not sent on, and sending it again cannot help. */
export const isRefusedWrite = (err: unknown): boolean => {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes(TOO_LARGE) || message.includes(UNREADABLE_WRITE);
};

/**
 * Two refused writes in a row with no successful send between: not one bad
 * memory but a relay that takes nothing. It is treated as down for an hour.
 */
export const WRITES_DOWN =
  'The memory service did not take what was sent, so nothing more is sent for now. Try again in an hour.';

const RETRY_AFTER_MS = 60 * 60 * 1000;
let refusedInRow = 0;
let downAt: number | undefined;

// The count stays after the hour: only a write that lands shows that the relay
// takes writes again, and until then a refusal leaves its turns unread. Every
// second one starts a new hour, so that one memory the relay refuses, read
// first each time, cannot hold back the sessions behind it for good.
export function noteWriteRefused(): void {
  if (++refusedInRow % 2 === 0) downAt = Date.now();
}
export function noteWriteSent(): void {
  refusedInRow = 0;
  downAt = undefined;
}
export const writesDown = (): boolean => downAt !== undefined && Date.now() - downAt < RETRY_AFTER_MS;
/** The relay's two guarded paths. The same helpers also call the public chain RPC. */
const GUARDED = /\/v1\/(subgraph|bundler)(\?|$)/;

type Path = 'subgraph' | 'bundler';
const refusedAt: Partial<Record<Path, number>> = {};
/** Per path, the order of its last refusal: an answer to an older request does not end it. */
const refusalOf: Partial<Record<Path, number>> = {};
let refusals = 0;

/** Taken before a request is sent, for {@link noteRelayResponse}. */
export const refusalsSoFar = (): number => refusals;

/** Called with every answer of the relay: `sent` is the request's body. */
export async function noteRelayResponse(
  response: { status: number; ok?: boolean; clone?: () => { json(): Promise<unknown> } },
  url: string,
  sent?: string,
  sentAt = refusals,
): Promise<void> {
  const path = GUARDED.exec(url)?.[1] as Path | undefined;
  if (!path) return;
  if (response.status === 426) {
    const body = (await response.clone?.().json().catch(() => null)) as { error_code?: unknown } | null | undefined;
    if (body?.error_code === 'client_unsupported') {
      refusedAt[path] = Date.now();
      refusalOf[path] = ++refusals;
    }
  } else if (response.ok && (refusalOf[path] ?? 0) <= sentAt) {
    // A gas price answer says nothing about a write: only a UserOp body does.
    if (path === 'subgraph' || sent?.includes('"callData"')) delete refusedAt[path];
  }
}

const refused = (path: Path): boolean => Date.now() - (refusedAt[path] ?? -Infinity) < RETRY_AFTER_MS;

export const readsRefused = (): boolean => refused('subgraph');
/** Reads or writes are refused: nothing new is saved. */
export const relayTooOld = (): boolean => refused('subgraph') || refused('bundler');

/** Nothing new can be saved now: what was said is left unread. */
export const nothingCanBeSaved = (): boolean => relayTooOld() || writesDown();
export const whyNothingIsSaved = (): string => (relayTooOld() ? TOO_OLD : WRITES_DOWN);
/** A refused write that is given up: one bad memory, not a relay that takes nothing. */
export const isDroppedWrite = (err: unknown): boolean => isRefusedWrite(err) && refusedInRow < 2;
