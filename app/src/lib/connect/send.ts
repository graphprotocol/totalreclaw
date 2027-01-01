/**
 * L3 — phrase-safety. Encrypt a key bundle to a CHECKED server and post it.
 *
 *   POST https://{host}/connect/{cs}/complete
 *        {v:2, client_pubkey, nonce, ciphertext, payload_type}
 *        → 200 {"v":1,"continue_token":"<base64url of 32 random bytes>"}
 *   then the browser goes to /oauth/authorize/continue?cs=…&ct=…
 *
 * `sendBundle` is the only function that sends anything derived from the
 * vault's keys, and it takes only a `VerifiedEnclave`. The continue token
 * stays in memory: never stored, logged or put in an error.
 */
import { b64urlEncode } from "../base64url";
import { b64urlToBytesStrict } from "./bytes";
import { assertVerified } from "./check";
import { enclaveBaseUrl } from "./config";
import { sealPairV2 } from "./pair";
import type { ConnectTarget, VerifiedEnclave } from "./types";

/** `gone`: 404 or 410, no such session. `already`: 409, this session is connected. */
export type SendFailure = "gone" | "already" | "rejected" | "unreachable" | "not-a-test-account";
export type SendOutcome =
  | { ok: true; continueToken: string }
  | { ok: false; failure: SendFailure; status?: number };

/** The token of a 200 answer, or null unless the body has exactly the expected shape. */
export function parseContinueToken(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.v !== 1 || typeof b.continue_token !== "string") return null;
  const bytes = b64urlToBytesStrict(b.continue_token, 32);
  if (!bytes) return null;
  const canonical = b64urlEncode(bytes) === b.continue_token;
  bytes.fill(0);
  return canonical ? b.continue_token : null;
}

/** Where the browser goes after a send that worked. The host is the checked one. */
export function continueUrl(target: ConnectTarget, continueToken: string): string {
  return `${enclaveBaseUrl(target)}/oauth/authorize/continue?cs=${encodeURIComponent(target.cs)}&ct=${encodeURIComponent(continueToken)}`;
}

/** CONSUMES `bundle`: it is zeroed before this returns, also on a failure. */
export async function sendBundle(
  enclave: VerifiedEnclave,
  bundle: Uint8Array,
  timeoutMs = 30_000,
): Promise<SendOutcome> {
  // Before sealing or any request.
  try {
    assertVerified(enclave);
  } catch (e) {
    bundle.fill(0);
    throw e;
  }
  const sealed = sealPairV2({ enclavePublicKey: enclave.ephPub, sid: enclave.target.cs, plaintext: bundle });
  const { target } = enclave;
  let res: Response;
  try {
    res = await fetch(`${enclaveBaseUrl(target)}/connect/${encodeURIComponent(target.cs)}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ v: 2, ...sealed, payload_type: "derived-bundle-v1" }),
    });
  } catch {
    return { ok: false, failure: "unreachable" };
  }
  if (res.status >= 200 && res.status < 300) {
    // No well-formed token, no way to go on.
    const token = parseContinueToken(await res.json().catch(() => null));
    return token ? { ok: true, continueToken: token } : { ok: false, failure: "rejected", status: res.status };
  }
  if (res.status === 409) return { ok: false, failure: "already", status: res.status };
  if (res.status === 404 || res.status === 410) return { ok: false, failure: "gone", status: res.status };
  return { ok: false, failure: "rejected", status: res.status };
}
