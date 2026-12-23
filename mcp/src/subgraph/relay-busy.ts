/**
 * A write does not sit out a long `Retry-After`.
 *
 * viem's HTTP transport waits as long as the header says before it sends a
 * request again, so a rate limit of an hour held the tool call for an hour.
 * {@link boundedFetch} allows {@link MAX_RETRY_WAIT_S} seconds of such waits
 * for one write, and then throws {@link RelayBusyError}.
 */

import { HttpRequestError } from 'viem';

export const MAX_RETRY_WAIT_S = 30;

export class RelayBusyError extends HttpRequestError {
  // viem sends an error with a code it does not know, and no status, only once.
  readonly code = -32099;
  constructor(readonly retryAfterS: number, url: string, readonly httpStatus = 429) {
    super({ url, details: `retry after ${retryAfterS} s` });
    this.name = 'RelayBusyError';
  }
}

/** Seconds, from either form of the header. Read the way viem reads it. */
function retryAfterSeconds(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number.parseInt(value, 10);
  if (!Number.isNaN(seconds)) return seconds;
  const ms = Date.parse(value) - Date.now();
  return ms > 0 ? Math.ceil(ms / 1000) : null;
}

/** `fetch` for the transports of one write. Make a new one for each write. */
export function boundedFetch(): typeof fetch {
  let left = MAX_RETRY_WAIT_S;
  return async (input, init) => {
    const res = await fetch(input, init);
    if (res.status === 429 || res.status === 503) {
      const wait = retryAfterSeconds(res.headers.get('Retry-After'));
      if (wait !== null) {
        if (wait > left) throw new RelayBusyError(wait, String(input), res.status);
        left -= wait;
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
  return reason === 'write_failed' && retryAfterS !== undefined
    ? { error: 'service_busy', message: busyMessage({ retryAfterS, sent: false }) }
    : {};
}
