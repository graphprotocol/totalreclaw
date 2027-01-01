/**
 * L3 — phrase-safety. List and end the assistants connected to a vault through
 * our server (docs/specs/totalreclaw/hosted-connect.md).
 *
 * The owner key signs the server's one-time nonce and stays in the browser.
 * The server answers with a short-lived token, kept in memory only, that can
 * list connections and end them; it opens no memory.
 *
 * Nothing signed and no token goes out before the server's proof passed
 * (`runSettingsCheck`). Both go sealed to the key of that proof, and only a
 * sealed reply says that something happened.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { toHex } from "./bytes";
import { assertVerifiedServer } from "./check";
import { assistantName } from "./config";
import { sealForReply } from "./pair";
import type { VerifiedServer } from "./types";

const REQUEST_SID = "totalreclaw-settings-request-v1";
const REPLY_SID = "totalreclaw-settings-reply-v1";

/** How long the server takes its token (`expires_in`). */
export const TOKEN_LIFE_MS = 300_000;

export interface Connection {
  id: string;
  /** From the page's own list; null for an assistant it does not know. */
  assistant: string | null;
  /** Unix seconds. */
  connectedAt: number;
  /** Unix seconds; null when the server does not say. */
  lastUsedAt: number | null;
  /** Address of the server's key for this connection; absent while it holds the owner key. */
  key?: string;
}

/** `expired`: the token is not accepted any more. `unchecked`: the server's proof did not pass. */
export type ConnectionsFailure = "unreachable" | "expired" | "failed" | "unchecked";

export class ConnectionsError extends Error {
  constructor(readonly failure: ConnectionsFailure) {
    super(`connections: ${failure}`);
    this.name = "ConnectionsError";
  }
}

// Base64url without line breaks or spaces: nothing the server sends can add a
// line to what the key signs.
const OPAQUE = /^[A-Za-z0-9_-]{22,64}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const utf8 = (text: string) => new TextEncoder().encode(text);

export const ownerAddress = (ownerKey: Uint8Array): string =>
  `0x${toHex(keccak_256(secp256k1.getPublicKey(ownerKey, false).slice(1)).slice(-20))}`;

/** EIP-191 `personal_sign` of `message`, as `0x` + r, s, v. */
export function personalSign(ownerKey: Uint8Array, message: string): string {
  const bytes = utf8(message);
  const prefix = utf8(`\x19Ethereum Signed Message:\n${bytes.length}`);
  const prefixed = new Uint8Array(prefix.length + bytes.length);
  prefixed.set(prefix);
  prefixed.set(bytes, prefix.length);
  const sig = secp256k1.sign(keccak_256(prefixed), ownerKey, { lowS: true });
  return `0x${toHex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}`;
}

/** The four signed lines and their signature. */
export function signConnections(ownerKey: Uint8Array, server: string, nonce: string): { message: string; signature: string } {
  if (!OPAQUE.test(nonce)) throw new ConnectionsError("failed");
  const message = [
    "totalreclaw-connections-v1",
    `server: ${server}`,
    `owner: ${ownerAddress(ownerKey)}`,
    `nonce: ${nonce}`,
  ].join("\n");
  return { message, signature: personalSign(ownerKey, message) };
}

async function request(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, {
      ...init,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new ConnectionsError("unreachable");
  }
}

const objectOf = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null) throw new ConnectionsError("failed");
  return value as Record<string, unknown>;
};

const opaque = (value: unknown): string => {
  if (typeof value !== "string" || !OPAQUE.test(value)) throw new ConnectionsError("failed");
  return value;
};

const post = (url: string, body: unknown) =>
  request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** One request, sealed to the key of the checked proof, and what its sealed reply says. */
async function ask(server: VerifiedServer, action: string, fields: object): Promise<Record<string, unknown>> {
  assertVerifiedServer(server);
  const { sealed, open } = sealForReply({
    enclavePublicKey: server.ephPub,
    sid: REQUEST_SID,
    replySid: REPLY_SID,
    plaintext: utf8(JSON.stringify({ v: 1, action, ...fields })),
  });
  const res = await post(`${server.base}/connections/sealed`, sealed);
  // The key of the proof is gone: the server has started again.
  if (res.status === 409) throw new ConnectionsError("expired");
  if (!res.ok) throw new ConnectionsError("failed");
  try {
    return objectOf(JSON.parse(new TextDecoder().decode(open(objectOf(await res.json()) as { nonce: unknown; ciphertext: unknown }))));
  } catch {
    throw new ConnectionsError("failed");
  }
}

/** `expired` for a token that ran out, `failed` for every other status but `done`. */
function check(reply: Record<string, unknown>, ...done: number[]): Record<string, unknown> {
  if (reply.status === 401) throw new ConnectionsError("expired");
  if (!done.includes(reply.status as number)) throw new ConnectionsError("failed");
  return reply;
}

/** Gives `fn` the owner key for as long as it runs (CryptoContext.withMasterKey). */
export type WithOwnerKey = <T>(fn: (ownerKey: Uint8Array) => Promise<T>) => Promise<T>;

/**
 * Prove ownership and get the short-lived token. The key is held for the nonce
 * and the signature only.
 */
export async function openConnections(server: VerifiedServer, withOwnerKey: WithOwnerKey): Promise<string> {
  assertVerifiedServer(server);
  // Inside the key's scope: the passkey prompt should come right after the click.
  const proof = await withOwnerKey(async (ownerKey) => {
    const challenge = await post(`${server.base}/connections/challenge`, {});
    if (!challenge.ok) throw new ConnectionsError("failed");
    const nonce = opaque(objectOf(await challenge.json().catch(() => null)).nonce);
    const { signature } = signConnections(ownerKey, server.host, nonce);
    return { owner: ownerAddress(ownerKey), nonce, signature };
  });
  const reply = await ask(server, "session", proof);
  // A 401 here is a refused signature, not a token that ran out.
  if (reply.status !== 200) throw new ConnectionsError("failed");
  return opaque(reply.token);
}

/** A time in seconds, not in milliseconds. */
const isSeconds = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value < 1e11;

export async function listConnections(server: VerifiedServer, token: string): Promise<Connection[]> {
  const body = check(await ask(server, "list", { token }), 200);
  if (!Array.isArray(body.connections)) throw new ConnectionsError("failed");
  const ids = new Set<string>();
  return body.connections.map((entry) => {
    const { id, assistant, connected_at: at, last_used_at: used, key } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !ID.test(id) || ids.has(id) || !isSeconds(at)) throw new ConnectionsError("failed");
    // The key decides what Disconnect revokes, so a wrong one is not skipped.
    if (key !== undefined && (typeof key !== "string" || !ADDRESS.test(key))) throw new ConnectionsError("failed");
    ids.add(id);
    const lastUsedAt = isSeconds(used) ? used : null;
    return { id, assistant: assistantName(assistant), connectedAt: at, lastUsedAt, ...(key === undefined ? {} : { key }) };
  });
}

/** A connection that is already gone counts as ended. */
export async function endConnection(server: VerifiedServer, token: string, id: string): Promise<void> {
  check(await ask(server, "end", { token, id }), 204, 404);
}

/** One entry of the account's key list, as core decodes it. */
export interface SessionKeyEntry {
  key: string;
  target: string;
  /** The last second (Unix time) at which the key works. */
  validUntil: number;
}

export interface AssistantRow {
  /** The connection at the server; null when the server names none. */
  id: string | null;
  /** A key that the chain lists, so one to revoke; else null. */
  key: string | null;
  assistant: string | null;
  connectedAt: number | null;
  lastUsedAt: number | null;
  validUntil: number | null;
}

/**
 * One list from the chain and the server: the server's connections as it lists
 * them, then the keys on the chain that it does not name. The chain says what a
 * key may do; the server only gives it a name. `server` is null when it cannot
 * be asked. A key whose end date has passed stays in the list: the device's
 * clock does not decide what still works.
 */
export function assistantRows(chain: SessionKeyEntry[], server: Connection[] | null): AssistantRow[] {
  const live = new Map(chain.map((e) => [e.key.toLowerCase(), e]));
  const rows: AssistantRow[] = (server ?? []).map((c) => {
    const entry = c.key ? live.get(c.key.toLowerCase()) : undefined;
    if (entry) live.delete(entry.key.toLowerCase());
    return {
      id: c.id,
      key: entry?.key ?? null,
      assistant: c.assistant,
      connectedAt: c.connectedAt,
      lastUsedAt: c.lastUsedAt,
      validUntil: entry?.validUntil ?? null,
    };
  });
  for (const entry of live.values()) {
    rows.push({ id: null, key: entry.key, assistant: null, connectedAt: null, lastUsedAt: null, validUntil: entry.validUntil });
  }
  return rows;
}
