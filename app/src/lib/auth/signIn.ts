/**
 * Sign-in to the managed relay: the owner key signs a challenge and the relay
 * answers with an access token. The app holds the owner key only during a
 * passkey or phrase step, so that is when it signs in, and nowhere else: a
 * token that is no longer taken locks the vault.
 *
 * `signLogin` is this app's own copy of the signer in core
 * (`rust/totalreclaw-core/src/login.rs`), pinned by its `login_vectors.json`.
 * It uses the curve and hash code that the app already loads.
 *
 * Never log a token, a key or a signature.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { PageError } from "../pageError";

export const CLIENT_TOO_OLD =
  "This version of TotalReclaw is too old for our service. Please update it.";
const UNREACHABLE = "We can’t reach TotalReclaw right now.";
const REQUEST_TIMEOUT_MS = 10_000;
const CLIENT = { "X-TotalReclaw-Client": "ts-spa-vault" };

// ── The signature ───────────────────────────────────────────────────────────

export interface LoginChallenge {
  domain: string;
  chainId: number;
  smartAccount: string;
  nonce: string;
  expiry: number;
}

const HOST_CHARS = /^[A-Za-z0-9._:[\]-]+$/;
const ADDRESS = /^0[xX][0-9a-fA-F]{40}$/;
const HEX = /^0[xX][0-9a-fA-F]+$/;

/** `host[:port]` of an http(s) URL, lower case, without the default port. */
function relayHost(relayUrl: string): string {
  const match = /^(https?):\/\/([^/?#]*)/i.exec(relayUrl.trim());
  const authority = match?.[2] ?? "";
  if (!match || !HOST_CHARS.test(authority)) throw new Error("The relay URL must be http(s)://host[:port].");
  const defaultPort = match[1].toLowerCase() === "https" ? ":443" : ":80";
  const host = authority.endsWith(defaultPort) ? authority.slice(0, -defaultPort.length) : authority;
  return host.toLowerCase();
}

const positive = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** The six signed lines. No field can hold a line break or a space. */
function loginMessage(c: LoginChallenge): string {
  const good =
    typeof c.domain === "string" && c.domain.length <= 253 && HOST_CHARS.test(c.domain) &&
    positive(c.chainId) && positive(c.expiry) &&
    typeof c.smartAccount === "string" && ADDRESS.test(c.smartAccount) &&
    typeof c.nonce === "string" && HEX.test(c.nonce);
  if (!good) throw new Error("The sign-in challenge is malformed.");
  return [
    "totalreclaw-login-v1",
    `domain: ${c.domain}`,
    `chainId: ${c.chainId}`,
    `account: ${c.smartAccount.toLowerCase()}`,
    `nonce: ${c.nonce.toLowerCase()}`,
    `expiry: ${c.expiry}`,
  ].join("\n");
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const EIP191 = new TextEncoder().encode("\x19Ethereum Signed Message:\n32");

/** `0x` + r, s and v of the EIP-191 signature over the message's keccak256. */
export function signLogin(c: LoginChallenge, privateKey: Uint8Array, relayUrl: string): string {
  const digest = keccak_256(new TextEncoder().encode(loginMessage(c)));
  if (c.domain.toLowerCase() !== relayHost(relayUrl)) {
    throw new Error("The sign-in challenge is not for the configured relay.");
  }
  const prefixed = new Uint8Array(EIP191.length + digest.length);
  prefixed.set(EIP191);
  prefixed.set(digest, EIP191.length);
  const signature = secp256k1.sign(keccak_256(prefixed), privateKey, { lowS: true });
  return `0x${toHex(signature.toCompactRawBytes())}${(27 + signature.recovery).toString(16)}`;
}

// ── The exchange ────────────────────────────────────────────────────────────

export class SignInError extends PageError {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SignInError";
  }
}

/** `legacy`: a relay without sign-in, so requests carry the auth key as before. */
export type SignInResult =
  | { kind: "session"; token: string; receivedAt: number; expiresIn: number }
  | { kind: "legacy" };

type Body = Record<string, unknown>;

// After a failed sign-in no request leaves for a moment, so that no passkey
// prompt is spent on a try that will fail the same way.
/** Set by a 429: its end (ms). Also kept in the tab, so that a reload keeps it. */
let limitedUntil = 0;
const LIMIT_KEY = "totalreclaw-spa:signin-wait";
/** After any other failure: 1, 2, 4, 8, then 15 seconds, ended by a sign-in that works. */
let failures = 0;
let paused: { until: number; error: SignInError } | null = null;

/** Set once a tab on the auth key has been locked because that is no longer taken. */
let lockedAsTooOld = false;

/** A 429 answer's own wait, an hour at most; a minute if it names none. */
const retryAfter = (body: Body): number =>
  Number(body.retry_after) > 0 ? Math.min(Number(body.retry_after), 3600) : 60;

const inMinutes = (seconds: number) => {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  return minutes === 1 ? "in a minute" : `in ${minutes} minutes`;
};

/** The end of a 429's wait as this tab kept it; nothing over an hour is taken. */
function keptLimit(): number {
  try {
    const until = Number(sessionStorage.getItem(LIMIT_KEY));
    return until <= Date.now() + 3600_000 ? until : 0;
  } catch {
    return 0;
  }
}

function keepLimit(until: number): void {
  limitedUntil = until;
  try {
    sessionStorage.setItem(LIMIT_KEY, String(until));
  } catch {
    // Without storage the wait holds until a reload.
  }
}

/** The failure that still stands, or null. */
export function signInWait(): SignInError | null {
  const seconds = (Math.max(limitedUntil, keptLimit()) - Date.now()) / 1000;
  if (seconds > 0) {
    return new SignInError("rate_limited", `Too many sign-ins. Try again ${inMinutes(seconds)}.`);
  }
  return paused && Date.now() < paused.until ? paused.error : null;
}

/** Seconds left of the short wait after a failed sign-in; 0 for a 429's wait. */
export function signInPause(): number {
  return paused ? Math.max(0, Math.ceil((paused.until - Date.now()) / 1000)) : 0;
}

/** For tests: forget what this page has been told. */
export function resetSignInMemory(): void {
  keepLimit(0);
  failures = 0;
  paused = null;
  lockedAsTooOld = false;
}

async function post(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: CLIENT,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...init,
    });
  } catch {
    throw new SignInError("unreachable", UNREACHABLE);
  }
}

async function bodyOf(response: Response): Promise<Body> {
  const body: unknown = await response.json().catch(() => null);
  return body && typeof body === "object" ? (body as Body) : {};
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The sentence for an answer that refuses a sign-in or a sign-out. */
function refused(status: number, body: Body, serverUrl: string): SignInError {
  const code = text(body.error_code) || (status === 429 ? "rate_limited" : "sign_in_failed");
  if (code === "rate_limited") {
    return new SignInError(code, `Too many sign-ins. Try again ${inMinutes(retryAfter(body))}.`);
  }
  // Faults that the user cannot mend: a code to give us on the page, the
  // service and the account (only if it is an address) in the console.
  const faults: Record<string, string> = { bad_signature: "S1", smart_account_mismatch: "S2" };
  const fault = Object.hasOwn(faults, code) ? faults[code] : undefined;
  if (fault) {
    const expected = ADDRESS.test(text(body.expected)) ? `, expected account ${text(body.expected)}` : "";
    console.error(`TotalReclaw: sign-in ${fault}: ${code} from ${relayHost(serverUrl)}${expected}`);
    return new SignInError(
      code,
      // No "reload": the set-up page holds the phrase, and a reload drops it.
      `Sign-in failed. Try again in a moment. If it keeps happening, please tell us and give this code: ${fault}.`,
    );
  }
  if (code === "legacy_auth_disabled") return new SignInError(code, CLIENT_TOO_OLD);
  return new SignInError(code, "Sign-in failed. Try again in a moment.");
}

/** A refused sign-in. After a 429 nothing is sent until `retry_after` is over. */
function refusedSignIn(status: number, body: Body, serverUrl: string): SignInError {
  const error = refused(status, body, serverUrl);
  if (error.code === "rate_limited") keepLimit(Date.now() + retryAfter(body) * 1000);
  return error;
}

interface SignInArgs {
  serverUrl: string;
  smartAccount: string;
  sign: (challenge: LoginChallenge) => string | Promise<string>;
}

/**
 * One sign-in. `sign` is called with the challenge and may be called a second
 * time; it unwraps the owner key, signs and wipes it.
 */
export async function signIn(args: SignInArgs): Promise<SignInResult> {
  const waiting = signInWait();
  if (waiting) throw waiting;
  try {
    const result = await exchange(args);
    failures = 0;
    paused = null;
    return result;
  } catch (error) {
    // A cancelled passkey step is not a failed sign-in, and a 429 names its
    // own wait.
    if (error instanceof SignInError && error.code !== "rate_limited") {
      paused = { until: Date.now() + Math.min(15, 2 ** failures++) * 1000, error };
    }
    throw error;
  }
}

async function exchange(args: SignInArgs): Promise<SignInResult> {
  const { serverUrl } = args;
  const account = args.smartAccount.toLowerCase();

  for (let attempt = 1; ; attempt++) {
    const asked = await post(`${serverUrl}/v1/auth/challenge`);
    // Only this answer means a relay without sign-in.
    if (asked.status === 404) return { kind: "legacy" };
    const offered = await bodyOf(asked);
    if (!asked.ok) throw refusedSignIn(asked.status, offered, serverUrl);

    const challenge = {
      domain: offered.domain,
      chainId: offered.chain_id,
      smartAccount: account,
      nonce: offered.nonce,
      expiry: offered.expiry,
    } as LoginChallenge;
    try {
      loginMessage(challenge);
    } catch {
      throw new SignInError("invalid_challenge", "Sign-in failed. Try again in a moment.");
    }
    if (challenge.domain.toLowerCase() !== relayHost(serverUrl)) {
      console.warn("TotalReclaw: the relay names another host than the configured address; using the auth key.");
      return { kind: "legacy" };
    }
    const signature = await args.sign(challenge);

    const answer = await post(`${serverUrl}/v1/auth/login`, {
      headers: { ...CLIENT, "Content-Type": "application/json" },
      body: JSON.stringify({ v: 1, nonce: challenge.nonce, smart_account: account, signature }),
    });
    const body = await bodyOf(answer);
    if (answer.ok) {
      const token = text(body.access_token);
      if (!token) throw new SignInError("sign_in_failed", "Sign-in failed. Try again in a moment.");
      const lifetime = Number(body.expires_in);
      return {
        kind: "session",
        token,
        receivedAt: Math.floor(Date.now() / 1000),
        expiresIn: lifetime > 0 ? lifetime : 86_400,
      };
    }
    if (body.error_code === "challenge_invalid" && attempt === 1) continue;
    throw refusedSignIn(answer.status, body, serverUrl);
  }
}

// ── Sign-out ────────────────────────────────────────────────────────────────

/** Best effort and never awaited: a lock must not wait for the network. */
export function endSession(serverUrl: string, token: string): void {
  void fetch(`${serverUrl}/v1/auth/logout`, {
    method: "POST",
    headers: { ...CLIENT, Authorization: `Bearer ${token}` },
    keepalive: true,
  }).catch(() => {});
}

/** Ends every session of the account. Throws when the relay did not do it.
 *  `dead`: this token was already no longer taken. `no-sign-in`: the relay has
 *  no sign-in (any more), so nothing was ended there. */
export async function endAllSessions(serverUrl: string, token: string): Promise<"ended" | "dead" | "no-sign-in"> {
  const response = await post(`${serverUrl}/v1/auth/logout-all`, {
    headers: { ...CLIENT, Authorization: `Bearer ${token}` },
  });
  if (response.ok) return "ended";
  if (response.status === 404) return "no-sign-in";
  const body = await bodyOf(response);
  if (checkSession(token, response.status, body)) return "dead";
  // Its own limit: a wait here holds back no sign-in.
  if (response.status === 429) throw new PageError(`Try again ${inMinutes(retryAfter(body))}.`);
  throw new PageError("Try again in a moment.");
}

// ── A token the relay no longer takes ───────────────────────────────────────

export type SessionEnd = "expired" | "ended" | "environment";

const ENDED_CODES: Record<string, SessionEnd> = {
  token_expired: "expired",
  token_revoked: "ended",
  token_unknown: "ended",
  token_wrong_env: "environment",
};

let listener: ((token: string, why: SessionEnd) => void) | null = null;

export function onSessionEnded(fn: (token: string, why: SessionEnd) => void): () => void {
  listener = fn;
  return () => {
    if (listener === fn) listener = null;
  };
}

/** Says whether an answer ended the session of `token`, and tells the listener. */
export function checkSession(token: string, status: number, body: Body): boolean {
  if (status !== 401) return false;
  const code = text(body.error_code);
  // A 401 without a code, while signed in: the token is no longer taken either.
  const why = !code ? "ended" : Object.hasOwn(ENDED_CODES, code) ? ENDED_CODES[code] : undefined;
  if (!why) return false;
  if (why === "environment") console.warn("TotalReclaw: the session token is for another environment.");
  listener?.(token, why);
  return true;
}

/** The error for a request that was refused for its credential, or null. */
export function sessionRefusal(
  keys: { bearer: string; signIn?: unknown },
  status: number,
  answer: string,
): Error | null {
  if (status !== 401) return null;
  let body: Body = {};
  try {
    body = (JSON.parse(answer) as Body | null) ?? {};
  } catch {
    // Not JSON: a 401 without a code.
  }
  if (body.error_code === "legacy_auth_disabled") {
    // The relay takes tokens only by now: lock, so that the next unlock signs
    // in. Once, so that a next unlock without sign-in gets to read the error.
    if (!keys.signIn && !lockedAsTooOld) {
      lockedAsTooOld = true;
      listener?.(keys.bearer, "ended");
    }
    return new PageError(CLIENT_TOO_OLD);
  }
  if (keys.signIn && checkSession(keys.bearer, status, body)) {
    return new PageError("Your session ended. Unlock your vault to sign in again.");
  }
  return null;
}
