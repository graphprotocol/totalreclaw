/**
 * The wire rules of keyed search tags (index scheme 1, internal#573) that the
 * app shares with the other clients.
 */

/** Sent on every `/v1/subgraph` and `/v1/bundler` request, reads included. */
export const INDEX_SCHEME_HEADER = { "X-TotalReclaw-Index-Scheme": "1" } as const;

export const TOO_OLD =
  "This version of TotalReclaw is too old. Update it to use your memory. Reload this page to get the new version.";

const REJECTED: Record<string, string> = {
  payload_too_large: "Nothing was changed: this memory is too large to send.",
  payload_undecodable: "Nothing was changed: the service could not read what was sent.",
};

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
