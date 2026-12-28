/**
 * A write does not sit out a long `Retry-After`.
 *
 * viem's HTTP transport waits as long as the header says before it sends a
 * request again, so a rate limit of an hour held the tool call for an hour.
 * {@link boundedFetch} allows {@link MAX_RETRY_WAIT_S} seconds of such waits
 * for one write, and then throws {@link RelayBusyError}. The requests for the
 * receipt of an accepted operation are not part of it: viem ends that wait by
 * itself, and cutting it short reports a stored memory as not confirmed.
 */

import { SIGN_IN_HEADER, SIGN_IN_UNREACHABLE, SignInFailed } from '../relay-login.js';
import type { RelayAuth } from '../relay-login.js';
import { HttpRequestError } from 'viem';
import { relayTooOld, TOO_OLD } from './refused.js';

export const MAX_RETRY_WAIT_S = 30;
/** viem waits this long for a receipt, so a longer wait cannot end well. */
const MAX_RECEIPT_WAIT_S = 120;
/** A longer `Retry-After` is read as this: the answer is busy either way. */
const MAX_SHOWN_WAIT_S = 86_400;

export class RelayBusyError extends HttpRequestError {
  // viem sends an error with a code it does not know, and no status, only once.
  readonly code = -32099;
  /**
   * The start of the answer's body, for the checks that read what the relay
   * said (quota, refused sponsorship). Not enumerable and not part of the
   * message: it goes into no log and no answer.
   */
  declare readonly answer: string;

  constructor(readonly retryAfterS: number, url: string, readonly httpStatus = 429, answer = '') {
    super({ url, details: `retry after ${retryAfterS} s` });
    this.name = 'RelayBusyError';
    Object.defineProperty(this, 'answer', { value: answer });
  }
}

/**
 * Seconds, from either form of the header, read the way viem reads it. A
 * negative wait or a text that is neither form is no wait.
 */
function retryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number.parseInt(value, 10);
  if (!Number.isNaN(seconds)) return seconds < 0 ? null : Math.min(seconds, MAX_SHOWN_WAIT_S);
  const ms = Date.parse(value) - Date.now();
  return ms > 0 ? Math.min(Math.ceil(ms / 1000), MAX_SHOWN_WAIT_S) : null;
}

/**
 * `fetch` for the transports of one write. Make a new one for each write.
 * Once it has answered "busy" it sends nothing more, whatever the caller does.
 */
export function boundedFetch(auth?: RelayAuth): typeof fetch {
  let left = MAX_RETRY_WAIT_S;
  let busy: RelayBusyError | undefined;
  return async (input, init) => {
    if (busy) throw new RelayBusyError(busy.retryAfterS, String(input), busy.httpStatus, busy.answer);
    const res = await (auth ? auth.fetch(input, init) : fetch(input, init));
    // Before viem sees it: it would try again, and take the request for one that left.
    if (res.headers.has(SIGN_IN_HEADER)) {
      const { message } = await res.json().catch(() => ({})) as { message?: string };
      throw new SignInFailed(message ?? SIGN_IN_UNREACHABLE, retryAfterSeconds(res.headers.get('Retry-After')) ?? undefined);
    }
    if (res.status === 429 || res.status === 503) {
      const wait = retryAfterSeconds(res.headers.get('Retry-After'));
      if (wait !== null) {
        const receipt = typeof init?.body === 'string' && init.body.includes('"eth_getUserOperationReceipt"');
        if (wait > (receipt ? MAX_RECEIPT_WAIT_S : left)) {
          const answer = await res.text().then((text) => text.slice(0, 300), () => '');
          busy = new RelayBusyError(wait, String(input), res.status, answer);
          throw busy;
        }
        if (!receipt) left -= wait;
      }
    }
    return res;
  };
}

/** The busy answer behind `error`, if any; `sent` when the write may have left. */
export function busyIn(error: unknown): { retryAfterS: number; sent: boolean } | null {
  let sent = false;
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const e = cur as { name?: unknown; retryAfterS?: unknown; userOpSent?: unknown; cause?: unknown };
    if (e.userOpSent === true) sent = true;
    if (e.name === 'RelayBusyError') return { retryAfterS: e.retryAfterS as number, sent };
    cur = e.cause;
  }
  return null;
}

/**
 * True when the busy answer behind `error` does not say that the request was
 * turned away: a proxy can answer 503 after it passed the request on. Only a
 * 429 does.
 */
export function busyMayHaveArrived(error: unknown): boolean {
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10; depth++) {
    const e = cur as { name?: unknown; httpStatus?: unknown; cause?: unknown };
    if (e.name === 'RelayBusyError') return e.httpStatus !== 429;
    cur = e.cause;
  }
  return false;
}

export function busyMessage(busy: { retryAfterS: number; sent: boolean }, earlier = false): string {
  const s = busy.retryAfterS;
  const when = s < 90 ? `${s} seconds` : `${Math.ceil(s / 60)} minutes`;
  return busy.sent
    ? `The service is busy and the write was not confirmed. Check again in about ${when}.`
    : `The service is busy. Nothing ${earlier ? 'more ' : ''}was sent. Try again in about ${when}.`;
}

/** What a forget that met a busy service adds to its answer. */
export function forgetBusyFields(reason: string | undefined, retryAfterS: number | undefined) {
  const sent = reason === 'write_unknown';
  if ((reason === 'write_failed' || reason === 'reads_unavailable') && relayTooOld()) return { error: 'client_unsupported', message: TOO_OLD };
  return (sent || reason === 'write_failed') && retryAfterS !== undefined
    ? { error: 'service_busy', message: busyMessage({ retryAfterS, sent }) }
    : {};
}
