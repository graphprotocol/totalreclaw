/**
 * relay — the plugin's SINGLE outbound network site.
 *
 * Phase 1 (Task 1.2) of the OpenClaw native integration
 * (docs/plans/2026-06-21-openclaw-native-integration-plan.md, 2026-06-21):
 * consolidate EVERY `fetch(` call site into this one file so the OpenClaw
 * skill scanner's per-file env-harvesting rule can never trip on the
 * network path. The rule fires when a SINGLE file co-contains an env-var
 * read token AND an outbound-network primitive token (comments included —
 * see skill/scripts/check-scanner.mjs for the exact regex pair).
 *
 * Hard contract (enforced by relay.test.ts):
 *   - This file owns the outbound-network primitive. It is the ONLY plugin
 *     source file that does.
 *   - This file reads the environment NOWHERE. Every URL, header, and body
 *     arrives as a parameter — the caller resolves env/config (via
 *     `config.ts` / `entry.ts`), relay.ts just sends what it is given.
 *
 * Former fetch-owners (`api-client.ts`, `subgraph-search.ts`,
 * `subgraph-store.ts`) now call into the helpers below. They remain
 * env-free and network-free, so they are scanner-clean by construction.
 *
 * Two altitudes are exposed, each preserving the behavior of the call
 * site it replaced:
 *
 *   1. `relayFetch(opts)`   — lowest level. Performs the request and
 *      returns the raw `Response`. Used when the caller owns the response
 *      parsing (e.g. `api-client.ts`'s `assertOk` + per-endpoint JSON
 *      shape, `subgraph-search.ts`'s log-and-return-null GraphQL path).
 *
 *   2. `rpcRequest(opts)` / `rpcWithRetry(opts)` — JSON-RPC 2.0 over
 *      HTTP. `rpcRequest` is a single attempt returning the raw envelope
 *      (`{ result?, error? }`) so the caller can apply endpoint-specific
 *      validation (e.g. `eth_call` empty-result checks in
 *      `subgraph-store.ts`). `rpcWithRetry` wraps the same wire call with
 *      the Pimlico HTTP-429 / RPC-message-429 exponential-backoff retry
 *      loop used by the ERC-4337 bundler path; it returns the `.result`
 *      and throws on `.error` or non-2xx (preserving the legacy helper's
 *      contract).
 */

import { markNotSent } from '../forget/submit-outcome.js';
import { type LoginRequest, SIGN_IN_HEADER, SIGN_IN_UNREACHABLE, SignInFailed } from './relay-login.js';
import { loginFor } from './sign-in.js';
import { noteRelayResponse, refusalsSoFar, noteWriteRefused, noteWriteSent, TOO_LARGE, UNREADABLE_WRITE } from './too-old.js';

// ---------------------------------------------------------------------------
// Low level: the single fetch site
// ---------------------------------------------------------------------------

/** How a used-up monthly allowance is named, in whatever field (#929). */
const QUOTA_TEXT = /quota[ _-]?exceeded/i;

/**
 * Perform an outbound HTTP request.
 *
 * The ONLY function in the plugin that touches the network primitive
 * directly. Every other module reaches the wire through this helper or
 * the higher-level wrappers below.
 *
 * @param opts.url     Absolute URL (caller-resolved — never env-derived).
 * @param opts.method  HTTP method (default `'GET'`).
 * @param opts.headers Outbound headers (caller-built, e.g. via
 *                     `buildRelayHeaders`).
 * @param opts.body    Request body (string or undefined).
 * @returns The raw `Response`. The caller owns status checks and body
 *          parsing.
 */
export async function relayFetch(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Runs before the sign-in sends it a second time, and throws to stop it. */
  beforeRepeat?: () => void;
}): Promise<Response> {
  const init: LoginRequest = {
    method: opts.method ?? 'GET',
  };
  if (opts.headers !== undefined) init.headers = opts.headers;
  if (opts.body !== undefined) init.body = opts.body;
  if (opts.signal !== undefined) init.signal = opts.signal;
  if (opts.beforeRepeat !== undefined) init.beforeRepeat = opts.beforeRepeat;
  // A request with an account's auth key is sent with that account's sign-in.
  const login = loginFor(opts.headers?.Authorization);
  const sentAt = refusalsSoFar();
  const response = await (login ? login.fetch(opts.url, init) : fetch(opts.url, init));
  // Nothing left this machine: the caller gets the reason, and a write is not stored.
  if (response.headers?.has(SIGN_IN_HEADER)) {
    const { message } = (await response.json().catch(() => ({}))) as { message?: string };
    const wait = Number(response.headers.get('Retry-After'));
    throw new SignInFailed(message ?? SIGN_IN_UNREACHABLE, wait > 0 ? wait : undefined);
  }
  await noteRelayResponse(response, opts.url, opts.body, sentAt);
  return response;
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 helpers
// ---------------------------------------------------------------------------

/** A call without an answer ends: a write that was sent is then unconfirmed. */
const RPC_LIMIT_MS = 60_000;

/** Minimal JSON-RPC 2.0 response envelope. */
export interface RpcEnvelope {
  result?: unknown;
  error?: { message: string; code?: number; data?: unknown };
}

/** A 5xx: `isNoService` counts it as the service being away. */
const serverDown = (status: number, method: string) =>
  Object.assign(new Error(`Relay returned HTTP ${status} for ${method}`), { serverDown: true });

/**
 * Perform a single JSON-RPC 2.0 call. Returns the raw envelope so the
 * caller can apply endpoint-specific validation (empty-result checks,
 * custom error messages, etc.).
 *
 * Does NOT retry — use {@link rpcWithRetry} for the bundler path that
 * needs Pimlico 429 backoff.
 */
export async function rpcRequest(opts: {
  url: string;
  headers: Record<string, string>;
  method: string;
  params: unknown[];
}): Promise<RpcEnvelope> {
  const res = await relayFetch({
    url: opts.url,
    method: 'POST',
    headers: opts.headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: opts.method, params: opts.params }),
    signal: AbortSignal.timeout(RPC_LIMIT_MS),
  });
  // The chain/bundler RPCs historically did NOT throw on HTTP non-2xx
  // here — they parsed the JSON body and let the caller decide. Preserve
  // that: only parse what the server sent, envelope-or-not. A 5xx is no
  // answer about the request.
  if (res.status >= 500) throw serverDown(res.status, opts.method);
  return (await res.json()) as RpcEnvelope;
}

/** About how long all the retries of {@link rpcWithRetry} take together. */
export const RETRY_WINDOW_S = 135;

/**
 * Wrap a JSON-RPC call with exponential backoff for HTTP 429 (rate limit)
 * responses from Pimlico. Max 5 retries with 5s base delay, doubling each
 * attempt, capped at 60s, plus random jitter (0-1000ms). Total retry
 * window: ~135s (5+10+20+40+60 plus jitter). All other HTTP or RPC
 * errors throw immediately.
 *
 * Returns the JSON-RPC `result` on success. Throws `RPC <method>:
 * <message>` on a server-level RPC error, or `Relay returned HTTP <status>
 * for <method>` on a non-2xx, non-429 HTTP status.
 *
 * Behavior-preserving extraction of the legacy helper that lived in
 * `subgraph-store.ts`.
 */
export async function rpcWithRetry(opts: {
  url: string;
  headers: Record<string, string>;
  method: string;
  params: unknown[];
  /** Runs before the same request is sent again after a wait, and throws to stop it. */
  beforeRepeat?: () => void;
}): Promise<unknown> {
  const maxRetries = 5;
  const baseDelay = 5000;   // 5 seconds
  const maxDelay = 60_000;  // 60 seconds cap
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: opts.method, params: opts.params });

  // Every earlier attempt was turned away: stopped here, nothing left.
  const beforeRepeat = () => {
    try {
      opts.beforeRepeat?.();
    } catch (err) {
      markNotSent(err);
      throw err;
    }
  };

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    if (attempt > 1) beforeRepeat();
    const resp = await relayFetch({
      url: opts.url,
      method: 'POST',
      headers: opts.headers,
      body,
      signal: AbortSignal.timeout(RPC_LIMIT_MS),
      beforeRepeat,
    });

    if (resp.ok) {
      const json = (await resp.json()) as RpcEnvelope;
      if (json.error) {
        // Check if the RPC-level error message indicates a rate limit
        if (attempt <= maxRetries && /429|rate limit/i.test(json.error.message)) {
          const delay = Math.min(Math.pow(2, attempt - 1) * baseDelay, maxDelay) + Math.floor(Math.random() * 1000);
          console.error(`Pimlico rate limited, retrying in ${delay}ms (attempt ${attempt}/${maxRetries})...`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        // The same refusal can come as HTTP 200 with `data.reason` (#929).
        const usedUp = (json.error.data as { reason?: unknown } | undefined)?.reason === 'quota_exceeded' || QUOTA_TEXT.test(json.error.message);
        const rpcErr = new Error(`RPC ${opts.method}: ${json.error.message}${usedUp ? ' quota_exceeded' : ''}`) as Error & {
          rpcCode?: number;
          rpcData?: unknown;
        };
        // Keep the JSON-RPC `code` / `data` (e.g. `data.reason`) for callers
        // that branch on them; the message is unchanged.
        rpcErr.rpcCode = json.error.code;
        rpcErr.rpcData = json.error.data;
        throw rpcErr;
      }
      if (opts.method === 'eth_sendUserOperation') noteWriteSent();
      return json.result;
    }

    // HTTP-level 429 — retry with backoff, unless the wait named is past all the retries
    const askedS = resp.status === 429 ? Number(resp.headers?.get?.('retry-after')) : NaN;
    if (resp.status === 429 && attempt <= maxRetries && !(askedS > RETRY_WINDOW_S)) {
      const delay = Math.min(Math.pow(2, attempt - 1) * baseDelay, maxDelay) + Math.floor(Math.random() * 1000);
      console.error(`Pimlico rate limited, retrying in ${delay}ms (attempt ${attempt}/${maxRetries})...`);
      await new Promise(r => setTimeout(r, delay));
      continue;
    }

    // One write the relay cannot take. It was not sent on, and is not retried.
    if (resp.status === 400) {
      const code = ((await resp.json().catch(() => null)) as { error_code?: string } | null)?.error_code;
      if (code === 'payload_too_large' || code === 'payload_undecodable') {
        noteWriteRefused();
        throw new Error(code === 'payload_too_large' ? TOO_LARGE : UNREADABLE_WRITE);
      }
    }

    // A used-up monthly allowance is told apart from every other 403 (#550, #929).
    const refusal = resp.status === 403
      ? ((await resp.json().catch(() => null)) as { error?: string; error_code?: string } | null)
      : null;
    const quota = QUOTA_TEXT.test(JSON.stringify(refusal ?? '')) ? ' quota_exceeded' : '';
    if (resp.status >= 500) throw serverDown(resp.status, opts.method);
    const refused = new Error(`Relay returned HTTP ${resp.status}${quota} for ${opts.method}`);
    // A busy service: a run that can wait reads how long from here.
    throw resp.status === 429 ? Object.assign(refused, { busyForS: askedS > 0 ? askedS : 0 }) : refused;
  }

  // Should not be reached, but satisfies TypeScript
  throw new Error(`RPC ${opts.method}: max retries exceeded`);
}
