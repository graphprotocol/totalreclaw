/**
 * L3 — phrase-safety. What the page posts to a CHECKED server.
 *
 *   POST https://{host}/connect/{cs}/invitation
 *        {v:1, owner, signature, invitation?} → 204: this account may come
 *   POST https://{host}/connect/{cs}/complete
 *        {v:2, client_pubkey, nonce, ciphertext, payload_type}
 *        payload_type "vault-keys-v1" for a server with a key of its own, with
 *        the owner's signature sealed in (`ownerSignedKeys`), else
 *        "derived-bundle-v1"
 *        → 200 {"v":1,"continue_token":"<base64url of 32 random bytes>"}
 *   then the browser goes to /oauth/authorize/continue?cs=…&ct=…
 *
 * The first call carries the account's address and the owner's signature for
 * this sign-in, no key. `sendBundle` is the only function that sends the
 * vault's keys. Both take only a `VerifiedEnclave`. The continue token stays
 * in memory: never stored, logged or put in an error.
 */
import { sha256 } from "@noble/hashes/sha256";
import { b64urlEncode } from "../base64url";
import { b64urlToBytesStrict, toHex } from "./bytes";
import { assertVerified } from "./check";
import { enclaveBaseUrl } from "./config";
import { ownerAddress, personalSign } from "./connections";
import { sealPairV2 } from "./pair";
import type { ConnectTarget, VerifiedEnclave } from "./types";

/**
 * `gone`: 404 or 410, no such session. `already`: 409, this session is
 * connected. After the two `invitation-` answers the session takes another try.
 * `unreachable`: no answer, or a first call that the server was too busy for.
 */
export type SendFailure =
  | "gone"
  | "already"
  | "rejected"
  | "unreachable"
  | "not-a-test-account"
  | "invitation-needed"
  | "invitation-refused"
  | "too-many-tries"
  | "full"
  /** The operator stopped this vault. */
  | "stopped"
  /** The page was left, so the keys were not sent. */
  | "left"
  /** The server does not see its key on the account yet. Nothing was stored. */
  | "not-on-chain"
  /** The server was too busy for the keys. Nothing was stored. */
  | "busy"
  /** What was typed does not have the form of a code. Nothing was sent. */
  | "not-a-code";
export type SendOutcome =
  | { ok: true; continueToken: string }
  | { ok: false; failure: SendFailure; status?: number };

/** The refusals the page has words for, by status and the body's `error`. */
const REFUSALS: Record<string, SendFailure> = {
  "403 invitation_needed": "invitation-needed",
  "403 invitation_not_valid": "invitation-refused",
  "429 too_many_tries": "too-many-tries",
  "503 full": "full",
  "403 vault_stopped": "stopped",
  "409 key_not_on_chain": "not-on-chain",
  "503 chain_unreachable": "not-on-chain",
  "503 busy": "busy",
};

/** What a proxy in front of the server answers when the server does not. */
const FRONT_DOOR = [429, 502, 503, 504];

/** The owner's signed word that this account is the one of this sign-in. */
export interface Admission {
  v: 1;
  /** Owner address, lower case. */
  owner: string;
  signature: string;
}

export function signAdmission(ownerKey: Uint8Array, enclave: VerifiedEnclave): Admission {
  assertVerified(enclave);
  const { host, cs } = enclave.target;
  const owner = ownerAddress(ownerKey);
  const message = ["totalreclaw-invitation-v1", `server: ${host}`, `session: ${cs}`, `owner: ${owner}`].join("\n");
  return { v: 1, owner, signature: personalSign(ownerKey, message) };
}

/** What the owner's signature on the vault keys holds them to. */
export interface KeysBinding {
  server: string;
  session: string;
  /** The server's key for this session. */
  sessionKey: string;
}

/**
 * What is sealed for a server with a key of its own: the `vault-keys-v1` text,
 * and the owner's signature over this sign-in, that key, the account, the chain
 * and the hash of the text. `vaultKeys` is consumed. Shared vector:
 * tests/parity/fixtures/connect-keys-signature-v1.json.
 */
export function ownerSignedKeys(ownerKey: Uint8Array, binding: KeysBinding, vaultKeys: Uint8Array): Uint8Array {
  const vault_keys = new TextDecoder().decode(vaultKeys);
  const { account } = JSON.parse(vault_keys) as { account: { smart_account: string; chain_id: number } };
  const message = [
    "totalreclaw-connect-keys-v1",
    `server: ${binding.server}`,
    `session: ${binding.session}`,
    `key: ${binding.sessionKey.toLowerCase()}`,
    `account: ${account.smart_account.toLowerCase()}`,
    `chain: ${account.chain_id}`,
    `vault-keys-sha256: ${toHex(sha256(vaultKeys))}`,
  ].join("\n");
  vaultKeys.fill(0);
  const owner_signature = personalSign(ownerKey, message);
  return new TextEncoder().encode(JSON.stringify({ v: 1, vault_keys, owner_signature }));
}

export function signVaultKeys(ownerKey: Uint8Array, enclave: VerifiedEnclave, vaultKeys: Uint8Array): Uint8Array {
  assertVerified(enclave);
  const { target, sessionKey } = enclave;
  if (!sessionKey) throw new Error("this server has no key of its own");
  return ownerSignedKeys(ownerKey, { server: target.host, session: target.cs, sessionKey }, vaultKeys);
}

/**
 * The code as the server reads it, or null for anything else. The code is not
 * encrypted like the keys, so only a code may be sent as one: a recovery phrase
 * typed into its field stays here. Spaces and dashes (also the long ones of a
 * mail program) do not count.
 */
export function parseInvitationCode(typed: string): string | null {
  const plain = typed.replace(/[\s\p{Pd}\u2212]/gu, "").toUpperCase();
  // 16 digits and letters, without I, L, O and U.
  return /^[0-9A-HJKMNP-TV-Z]{16}$/.test(plain) ? plain : null;
}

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

/** One request to the checked server; null when it gets no answer. */
async function post({ target }: VerifiedEnclave, path: string, body: unknown, timeoutMs: number): Promise<Response | null> {
  try {
    return await fetch(`${enclaveBaseUrl(target)}/connect/${encodeURIComponent(target.cs)}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
      // A member that is undefined is left out by JSON.
      body: JSON.stringify(body),
    });
  } catch {
    return null;
  }
}

async function refusal(res: Response): Promise<SendFailure> {
  if (res.status === 404 || res.status === 410) return "gone";
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return REFUSALS[`${res.status} ${String(body?.error)}`] ?? (res.status === 409 ? "already" : "rejected");
}

export type AdmissionOutcome = { ok: true } | { ok: false; failure: SendFailure; status?: number };

/**
 * The first call, before anything is done for an account: may it come? A
 * server that asks for codes answers `invitation-needed` for a new one.
 */
export async function sendAdmission(
  enclave: VerifiedEnclave,
  admission: Admission,
  invitation?: string,
  timeoutMs = 30_000,
): Promise<AdmissionOutcome> {
  assertVerified(enclave);
  const code = invitation === undefined ? undefined : parseInvitationCode(invitation);
  if (code === null) return { ok: false, failure: "not-a-code" };
  const res = await post(enclave, "invitation", { ...admission, invitation: code }, timeoutMs);
  if (!res) return { ok: false, failure: "unreachable" };
  if (res.status === 204) return { ok: true };
  // Nothing of the keys has been sent, so "busy" is just another try.
  const failure = res.status === 503 && (await res.clone().text()).includes("busy") ? "unreachable" : await refusal(res);
  return { ok: false, failure, status: res.status };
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
  const payload_type = enclave.sessionKey ? "vault-keys-v1" : "derived-bundle-v1";
  const res = await post(enclave, "complete", { v: 2, ...sealed, payload_type }, timeoutMs);
  if (!res) return { ok: false, failure: "unreachable" };
  if (res.status >= 200 && res.status < 300) {
    // No well-formed token, no way to go on.
    const token = parseContinueToken(await res.json().catch(() => null));
    return token ? { ok: true, continueToken: token } : { ok: false, failure: "rejected", status: res.status };
  }
  const failure = await refusal(res);
  // Not one of the server's own answers: the same keys go again.
  const busy = failure === "rejected" && FRONT_DOOR.includes(res.status);
  return { ok: false, failure: busy ? "busy" : failure, status: res.status };
}
