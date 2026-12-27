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

const RETRY_AFTER_MS = 60 * 60 * 1000;
/** The relay's two guarded paths. The same helpers also call the public chain RPC. */
const GUARDED = /\/v1\/(subgraph|bundler)(\?|$)/;

type Path = 'subgraph' | 'bundler';
const refusedAt: Partial<Record<Path, number>> = {};

/** Called with every answer of the relay. */
export async function noteRelayResponse(
  response: { status: number; ok?: boolean; clone?: () => { json(): Promise<unknown> } },
  url: string,
): Promise<void> {
  const path = GUARDED.exec(url)?.[1] as Path | undefined;
  if (!path) return;
  if (response.status === 426) {
    const body = (await response.clone?.().json().catch(() => null)) as { error_code?: unknown } | null | undefined;
    if (body?.error_code === 'client_unsupported') refusedAt[path] = Date.now();
  } else if (response.ok) {
    delete refusedAt[path];
  }
}

const refused = (path: Path): boolean => Date.now() - (refusedAt[path] ?? -Infinity) < RETRY_AFTER_MS;

export const readsRefused = (): boolean => refused('subgraph');
/** Reads or writes are refused: nothing new is saved. */
export const relayTooOld = (): boolean => refused('subgraph') || refused('bundler');
