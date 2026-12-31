/**
 * The wire rules of keyed search tags (index scheme 1, internal#573) that the
 * app shares with the other clients.
 */

import { PageError, shownText } from "./pageError";

/** Sent on every `/v1/subgraph` and `/v1/bundler` request, reads included. */
export const INDEX_SCHEME_HEADER = { "X-TotalReclaw-Index-Scheme": "1" } as const;

/** The update step of a web app is a reload. It may not be enough yet, so no promise. */
export const TOO_OLD =
  "This version of TotalReclaw is too old to use your memory. Reload the page. If this message comes back, try again later.";

export const TOO_LARGE = "Nothing was changed: this memory is too large to send.";

const REJECTED: Record<string, string> = {
  payload_too_large: TOO_LARGE,
  payload_undecodable: "Nothing was changed: the service could not read what was sent.",
};

/** A write that was sent, with no receipt that says it worked. */
export class NotConfirmed extends PageError {}

/** The banner for a failed write. A write that is not confirmed may have
 *  worked, so it gets no "Couldn’t ..." in front. */
export function writeFailure(couldNot: string, error: unknown): string {
  if (error instanceof NotConfirmed) return error.message;
  return `${couldNot}: ${shownText(error)}`;
}

/**
 * The plain sentence for an answer that says what is wrong: HTTP 426
 * `client_unsupported` and "too many requests" on either route, and on the
 * bundler the month's limit and HTTP 400 `payload_too_large` /
 * `payload_undecodable`. Null for every other answer.
 */
export function relayRefusal(route: "subgraph" | "bundler", status: number, body: string): Error | null {
  let code: unknown;
  let name: unknown;
  try {
    const answer = JSON.parse(body) as { error_code?: unknown; error?: unknown } | null;
    code = answer?.error_code;
    name = code ?? answer?.error;
  } catch {
    return null;
  }
  if (status === 426 && code === "client_unsupported") return new PageError(TOO_OLD);
  if (name === "rate_limited") return new PageError("Too many requests just now. Try again in a few minutes.");
  if (route === "bundler" && status === 403 && name === "quota_exceeded") {
    return new PageError("Nothing was changed: you have reached this month’s limit of your plan.");
  }
  if (route === "bundler" && status === 400 && typeof code === "string" && Object.hasOwn(REJECTED, code)) {
    return new PageError(REJECTED[code]);
  }
  return null;
}
