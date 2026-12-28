// GENERATED from mcp/src/forget/submit-outcome.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * Did a UserOp that threw get written? (#934, spec section 4.1.)
 *
 * `refused`: certainly not written. The relay or bundler answered with an error.
 * `unknown`: a timeout, a lost connection or no receipt. Anything that is not
 * clearly a refusal counts as unknown.
 *
 * A reverted operation does not throw: it comes back with `success: false`.
 */

import { busyMayHaveArrived } from './shims.js';

/** Set by the submit code once the bundler has accepted the UserOp. */
export interface SentUserOpError {
  userOpSent?: boolean;
  userOpNotSent?: boolean;
}

/** Set when the send failed before any UserOp left. */
export function markNotSent(err: unknown): void {
  if (err && typeof err === 'object') (err as SentUserOpError).userOpNotSent = true;
}

export function markUserOpSent(err: unknown): unknown {
  if (err && typeof err === 'object') (err as SentUserOpError).userOpSent = true;
  return err;
}

/**
 * viem's HTTP transport sends a request again when its answer was lost. Counts
 * the sends of one UserOp: after a second send, even a refusal (for example
 * "invalid account nonce") may answer the copy while the first still lands.
 *
 * `beforeSend` runs right before each send and throws to stop it (the content
 * was forgotten meanwhile). Stopped before the first send, nothing has left;
 * stopped before a later one, the outcome is unknown.
 */
export function userOpSends(beforeSend?: () => void): {
  onFetchRequest: (request: Request, init?: RequestInit) => Promise<void>;
  /** For an error thrown by the send. */
  mark: (err: unknown) => unknown;
} {
  let sends = 0;
  let stop: { error: unknown } | undefined;
  return {
    onFetchRequest: async (_request, init) => {
      if (typeof init?.body !== 'string' || !init.body.includes('"eth_sendUserOperation"')) return;
      const check = () => {
        try {
          beforeSend?.();
        } catch (error) {
          stop = { error };
          throw error;
        }
      };
      check();
      sends++;
      // The sign-in sends it again only after the relay turned this one away.
      (init as { beforeRepeat?: () => void }).beforeRepeat = () => {
        sends--;
        check();
        sends++;
      };
    },
    mark: (err) => {
      if (stop && sends === 0) return stop.error;
      const perhaps = sends > 1 || !!stop || (sends > 0 && busyMayHaveArrived(err));
      return perhaps ? markUserOpSent(err) : err;
    },
  };
}

export function submitOutcome(error: unknown): 'refused' | 'unknown' {
  const seen = new Set<unknown>();
  let refused = false;
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10 && !seen.has(cur); depth++) {
    seen.add(cur);
    const e = cur as { name?: unknown; status?: unknown; code?: unknown; userOpSent?: unknown; userOpNotSent?: unknown; cause?: unknown };
    if (e.userOpNotSent === true) return 'refused';
    // Accepted by the bundler: a later failure says nothing about the chain.
    if (e.userOpSent === true) return 'unknown';
    // Busy, and not marked above: turned away, or stopped before the send.
    if (e.name === 'RelayBusyError') return 'refused';
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return 'unknown';
    if (e.name === 'HttpRequestError') {
      const status = typeof e.status === 'number' ? e.status : 0;
      // A 5xx or a 408 can come from a proxy after the request was accepted.
      if (status >= 400 && status < 500 && status !== 408) refused = true;
      else return 'unknown';
    }
    // A JSON-RPC error object: the bundler or paymaster answered.
    if (e.name === 'RpcRequestError' && typeof e.code === 'number') {
      if (typeof e.status === 'number' && (e.status >= 500 || e.status === 408)) return 'unknown';
      refused = true;
    }
    cur = e.cause;
  }
  return refused ? 'refused' : 'unknown';
}
