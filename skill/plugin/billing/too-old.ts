/**
 * The relay answers HTTP 426 with `client_unsupported` to a client that is too
 * old for it. Then every memory surface says so: a refused read must never look
 * like an empty vault. It is asked again after an hour, and a request that
 * passes ends the state at once.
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

const RETRY_AFTER_MS = 60 * 60 * 1000;
/** The relay's two guarded paths. The same helpers also call the public chain RPC. */
const GUARDED = /\/v1\/(subgraph|bundler)(\?|$)/;

let refusedAt: number | undefined;

/** Called with every answer of the relay. */
export async function noteRelayResponse(
  response: { status: number; ok?: boolean; clone?: () => { json(): Promise<unknown> } },
  url: string,
): Promise<void> {
  if (!GUARDED.test(url)) return;
  if (response.status === 426) {
    const body = (await response.clone?.().json().catch(() => null)) as { error_code?: unknown } | null | undefined;
    if (body?.error_code === 'client_unsupported') refusedAt = Date.now();
  } else if (response.ok) {
    refusedAt = undefined;
  }
}

export const relayTooOld = (): boolean => refusedAt !== undefined && Date.now() - refusedAt < RETRY_AFTER_MS;
