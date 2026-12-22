/**
 * Did a UserOp that threw get written? (#934, spec section 4.1.)
 *
 * `refused`: certainly not written. The relay or bundler answered with an error.
 * `unknown`: a timeout, a lost connection or no receipt. Anything that is not
 * clearly a refusal counts as unknown.
 *
 * A reverted operation does not throw: it comes back with `success: false`.
 */

/** Set by the submit code once the bundler has accepted the UserOp. */
export interface SentUserOpError {
  userOpSent?: boolean;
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
 * `beforeResend` throws to stop a later send (the content was forgotten since
 * the first one). The outcome is then unknown too.
 */
export function userOpSends(beforeResend?: () => void): {
  onFetchRequest: (request: Request, init?: RequestInit) => Promise<void>;
  /** For an error thrown by the send. */
  mark: (err: unknown) => unknown;
} {
  let sends = 0;
  let stopped = false;
  return {
    onFetchRequest: async (_request, init) => {
      if (typeof init?.body !== 'string' || !init.body.includes('"eth_sendUserOperation"')) return;
      if (sends > 0 && beforeResend) {
        try {
          beforeResend();
        } catch (err) {
          stopped = true;
          throw err;
        }
      }
      sends++;
    },
    mark: (err) => (sends > 1 || stopped ? markUserOpSent(err) : err),
  };
}

export function submitOutcome(error: unknown): 'refused' | 'unknown' {
  const seen = new Set<unknown>();
  let refused = false;
  let cur: unknown = error;
  for (let depth = 0; cur && typeof cur === 'object' && depth < 10 && !seen.has(cur); depth++) {
    seen.add(cur);
    const e = cur as { name?: unknown; status?: unknown; code?: unknown; userOpSent?: unknown; cause?: unknown };
    // Accepted by the bundler: a later failure says nothing about the chain.
    if (e.userOpSent === true) return 'unknown';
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
