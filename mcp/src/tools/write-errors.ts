/**
 * Shared error handling for every write path (remember, debrief, pin, unpin,
 * retype, set_scope).
 *
 * Two rules:
 *  1. A quota error (relay 403 `quota_exceeded`) must never be swallowed into a
 *     per-item failure. Write paths call `rethrowIfQuota` first so the dispatch
 *     guard returns the standard quota response (`isError: true`, upgrade hint).
 *  2. Any other submission failure is reported as ONE line (`shortErrorMessage`)
 *     — never viem's full request dump (callData, gas fields, signatures).
 */

import { busyIn, busyMessage } from '../subgraph/relay-busy.js';
import { refusalIn, signInRefusalIn } from '../subgraph/refused.js';

/** viem's "HTTP request failed." and "took too long" for a request to the relay, in plain words. */
function relayLost(error: unknown): string | null {
  for (let cur: any = error, depth = 0; cur && depth < 5; cur = cur.cause, depth++) {
    if ((cur.name !== 'HttpRequestError' && cur.name !== 'TimeoutError') || !String(cur.url).includes('/v1/')) continue;
    return cur.status
      ? `The TotalReclaw service answered with an error (HTTP ${cur.status}).`
      : 'The TotalReclaw service could not be reached or did not answer. Check the internet connection.';
  }
  return null;
}

/**
 * True when the error is the relay's "monthly write limit reached" answer.
 * Checks the full message (viem puts the relay body in `Details:` at the very
 * end), the `details` field and the cause chain.
 */
export function isQuotaExceededError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  for (let depth = 0; cur && depth < 5 && !seen.has(cur); depth++) {
    seen.add(cur);
    if (cur instanceof Error) {
      // `answer`: the body behind a busy answer (subgraph/relay-busy.ts).
      const { details, answer } = cur as { details?: unknown; answer?: unknown };
      const texts = [cur.message, details, answer];
      for (const t of texts) {
        if (typeof t === 'string') {
          const lower = t.toLowerCase();
          if (lower.includes('quota_exceeded') || lower.includes('quota exceeded')) return true;
        }
      }
      cur = (cur as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return false;
}

/** Rethrow quota errors so the dispatch guard turns them into the quota response. */
export function rethrowIfQuota(error: unknown): void {
  if (isQuotaExceededError(error)) throw error;
}

/**
 * One-line, hex-free description of a write failure: viem's `shortMessage`
 * when present, otherwise the first line of `message`.
 */
export function shortErrorMessage(error: unknown): string {
  const refusal = refusalIn(error);
  if (refusal) return refusal.message;
  const signIn = signInRefusalIn(error);
  if (signIn) return signIn;
  const busy = busyIn(error);
  if (busy) return busyMessage(busy);
  const lost = relayLost(error);
  if (lost) return lost;
  if (error instanceof Error) {
    const short = (error as { shortMessage?: unknown }).shortMessage;
    const raw = typeof short === 'string' && short.trim() ? short : error.message;
    const line = (raw.split('\n')[0] ?? '').trim();
    return line.length > 300 ? `${line.slice(0, 300)}...` : line || 'Unknown error';
  }
  const s = String(error ?? '').split('\n')[0]?.trim();
  return s ? (s.length > 300 ? `${s.slice(0, 300)}...` : s) : 'Unknown error';
}

/**
 * The error for operators (stderr only, never the tool response): the short
 * message and viem `details` of each cause, so codes like AA25 survive. viem's
 * full message repeats the whole request (calldata with the encrypted text and
 * the search tags, and the signature), and the host app keeps these logs, so it
 * is not printed.
 */
export function describeErrorFull(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string') return;
    const line = (value.split('\n')[0] ?? '').trim().replace(/0x[0-9a-fA-F]{64,}/g, '0x...').slice(0, 300);
    if (line && !parts.includes(line)) parts.push(line);
  };
  for (let cur: unknown = error; cur && !seen.has(cur) && seen.size < 10; cur = (cur as { cause?: unknown }).cause) {
    seen.add(cur);
    const e = cur as { shortMessage?: unknown; details?: unknown; message?: unknown };
    add(typeof e.shortMessage === 'string' && e.shortMessage.trim() ? e.shortMessage : e.message);
    add(e.details);
    if (typeof cur !== 'object') break;
  }
  if (typeof error === 'string') add(error);
  return parts.join(' | ') || 'Unknown error';
}

export function logWriteError(context: string, error: unknown): void {
  console.error(`${context}: ${describeErrorFull(error)}`);
}
