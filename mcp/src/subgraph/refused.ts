/**
 * What the relay refuses for good, and what the user is told (internal#573).
 *
 * HTTP 426 with `error_code` `client_unsupported` on `/v1/subgraph` or
 * `/v1/bundler` means this version is too old. No other answer means that. It
 * is asked again after an hour, and a request that passes ends the state.
 *
 * HTTP 400 `payload_too_large` / `payload_undecodable` on `/v1/bundler` is one
 * bad write. The client works on, and the same payload is not sent again.
 */

import { SignInFailed, type RelayAuth } from '../relay-login.js';
import { RelayReadBlocked } from './read-block.js';

export const TOO_OLD =
  'This version of TotalReclaw is too old. Update it to use your memory; nothing new is saved until then. ' +
  'Set the server to `@totalreclaw/mcp-server@latest` in your app\'s settings and restart the app. ' +
  '(Claude Desktop extension: download the newest file and install it again.)';

const REJECTED = {
  payload_too_large: 'This memory was not stored: it is too large to send. Save it as several shorter memories.',
  payload_undecodable: 'This memory was not stored: the service could not read what was sent.',
} as const;

const RETRY_AFTER_MS = 60 * 60 * 1000;
/** The relay's two guarded paths. */
const GUARDED = /\/v1\/(subgraph|bundler)(\?|$)/;

export class ClientTooOld extends RelayReadBlocked {
  /** Read by `submitOutcome`: the relay forwarded nothing. */
  readonly userOpNotSent = true;
  constructor() {
    super('too_old', 426, { errorCode: 'client_unsupported', message: TOO_OLD });
    this.name = 'ClientTooOld';
  }
}

export class WriteRejected extends Error {
  readonly userOpNotSent = true;
  constructor(readonly code: keyof typeof REJECTED) {
    super(REJECTED[code]);
    this.name = 'WriteRejected';
  }
}

/** The words of a sign-in that stood in the way of a write. */
export function signInRefusalIn(error: unknown): string | undefined {
  return signInFailureIn(error)?.message;
}

export function signInFailureIn(error: unknown): SignInFailed | undefined {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    if (cur instanceof SignInFailed) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

type Route = 'subgraph' | 'bundler';
/** Per route: a search can pass while every write is refused. */
const refusedAt = new Map<Route, number>();
const probing = new Map<Route, Promise<void>>();
/** Per route, the order of its last refusal: an answer to an older request does not end it. */
const refusalOf = new Map<Route, number>();
let refusals = 0;
let told = false;

const routeOf = (url: string): Route | undefined => GUARDED.exec(url)?.[1] as Route | undefined;

export function relayTooOld(): boolean {
  return [...refusedAt.values()].some((at) => Date.now() - at < RETRY_AFTER_MS);
}

export function resetTooOld(): void {
  refusedAt.clear();
  probing.clear();
  told = false;
}

/**
 * Throws while the route is refused. Once the hour is over, one caller asks
 * again and the others wait for its answer: they go on if it ended the state,
 * and are refused without sending if it did not. Call the returned function
 * when the request is over.
 */
export async function admit(route: Route): Promise<() => void> {
  const at = refusedAt.get(route);
  if (at === undefined) return () => {};
  if (Date.now() - at < RETRY_AFTER_MS) throw new ClientTooOld();
  const asking = probing.get(route);
  if (asking) {
    await asking;
    if (refusedAt.has(route)) throw new ClientTooOld();
    return () => {};
  }
  let answered!: () => void;
  probing.set(route, new Promise<void>((resolve) => { answered = resolve; }));
  return () => { probing.delete(route); answered(); };
}

/** The refusal behind `error`, if it is one of the two above. */
export function refusalIn(error: unknown): ClientTooOld | WriteRejected | undefined {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    if (cur instanceof ClientTooOld || cur instanceof WriteRejected) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Reads the relay's answer, keeps the state, and returns the refusal it is. */
async function note(response: Response, url: string, sent: unknown, sentAt: number): Promise<ClientTooOld | WriteRejected | undefined> {
  const route = routeOf(url);
  if (!route) return undefined;
  if (response.ok) {
    if ((refusalOf.get(route) ?? 0) > sentAt) return undefined;
    // A gas price answer says nothing about a write: only a UserOp body does.
    if (route === 'subgraph' || (typeof sent === 'string' && sent.includes('"callData"'))) {
      refusedAt.delete(route);
      if (refusedAt.size === 0) told = false;
    }
    return undefined;
  }
  if (response.status !== 426 && response.status !== 400) return undefined;
  const body = await response.clone().json().catch(() => null) as { error_code?: unknown } | null;
  const code = body?.error_code;
  if (response.status === 426 && code === 'client_unsupported') {
    refusedAt.set(route, Date.now());
    refusalOf.set(route, ++refusals);
    // One line per refusal, also for the automatic capture, which has no one to tell.
    if (!told) console.error(`TotalReclaw: ${TOO_OLD}`);
    told = true;
    return new ClientTooOld();
  }
  if (route === 'bundler' && response.status === 400 && (code === 'payload_too_large' || code === 'payload_undecodable')) {
    return new WriteRejected(code);
  }
  return undefined;
}

/** `fetch` for a search: throws while, and when, the client is refused. */
export async function relayFetch(url: string, init: RequestInit, auth?: RelayAuth): Promise<Response> {
  const route = routeOf(url);
  const done = route ? await admit(route) : undefined;
  try {
    const sentAt = refusals;
    const response = await (auth ? auth.fetch(url, init) : fetch(url, init));
    const refusal = await note(response, url, init.body, sentAt);
    if (refusal instanceof ClientTooOld) throw refusal;
    return response;
  } finally {
    done?.();
  }
}

/**
 * For one write through viem, which buries the answer: `fetch` notes a refusal
 * and `errorFor` gives it in place of what viem threw. A write that may already
 * have left keeps viem's error.
 */
export function relayAnswers(inner: typeof fetch): { fetch: typeof fetch; errorFor(error: unknown): unknown } {
  let refusal: ClientTooOld | WriteRejected | undefined;
  let signIn: SignInFailed | undefined;
  // A send of the operation got past the sign-in, so it may have left.
  let sent = false;
  return {
    fetch: async (input, init) => {
      const send = typeof init?.body === 'string' && init.body.includes('"eth_sendUserOperation"');
      const sentAt = refusals;
      let response: Response;
      try {
        response = await inner(input, init);
      } catch (error) {
        const failed = signInFailureIn(error);
        if (failed) signIn = failed;
        else if (send) sent = true;
        throw error;
      }
      if (send) sent = true;
      // The sign-in works again: what fails from here on is not its doing.
      signIn = undefined;
      refusal = (await note(response, String(input), init?.body, sentAt)) ?? refusal;
      return response;
    },
    errorFor: (error) => {
      // viem counts its tries as sends; none of them passed the sign-in.
      if (signIn && !sent) return signIn;
      return refusal && !(error as { userOpSent?: unknown } | null)?.userOpSent ? refusal : error;
    },
  };
}

/** While the client is refused, `totalreclaw_status` says so. */
export function withTooOldNotice<T extends { content: Array<{ type: string; text: string }> }>(result: T): T {
  if (!relayTooOld()) return result;
  try {
    const parsed = JSON.parse(result.content[0].text) as Record<string, unknown>;
    parsed.memory = { error: TOO_OLD, error_code: 'client_unsupported' };
    if (typeof parsed.formatted === 'string') parsed.formatted = `${parsed.formatted}\n${TOO_OLD}`;
    return { ...result, content: [{ ...result.content[0], text: JSON.stringify(parsed) }, ...result.content.slice(1)] };
  } catch {
    return result;
  }
}
