/**
 * The wire rules of keyed search tags (index scheme 1, internal#573) that the
 * app shares with the other clients.
 */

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
export class NotConfirmed extends Error {}

/** The banner for a failed write. A write that is not confirmed may have
 *  worked, so it gets no "Couldn’t ..." in front. */
export function writeFailure(couldNot: string, error: unknown): string {
  if (error instanceof NotConfirmed) return error.message;
  return `${couldNot}: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * The plain sentence for an answer that the relay will give again and again:
 * HTTP 426 `client_unsupported` on either route, and HTTP 400
 * `payload_too_large` / `payload_undecodable` on the bundler. Null for every
 * other answer.
 */
export function relayRefusal(route: "subgraph" | "bundler", status: number, body: string): Error | null {
  let code: unknown;
  try {
    code = (JSON.parse(body) as { error_code?: unknown } | null)?.error_code;
  } catch {
    return null;
  }
  if (status === 426 && code === "client_unsupported") return new Error(TOO_OLD);
  if (route === "bundler" && status === 400 && typeof code === "string" && Object.hasOwn(REJECTED, code)) {
    return new Error(REJECTED[code]);
  }
  return null;
}
