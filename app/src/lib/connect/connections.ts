/**
 * L3 — phrase-safety. List and end the assistants connected to a vault through
 * our server (docs/specs/totalreclaw/hosted-connect.md).
 *
 * The owner key signs the server's one-time nonce and stays in the browser.
 * The server answers with a short-lived token, kept in memory only, that can
 * list connections and end them; it opens no memory.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { toHex } from "./bytes";
import { assistantName } from "./config";

export interface Connection {
  id: string;
  /** From the page's own list; null for an assistant it does not know. */
  assistant: string | null;
  /** Unix seconds. */
  connectedAt: number;
}

/** `expired`: the token is not accepted any more. */
export type ConnectionsFailure = "unreachable" | "expired" | "failed";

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

const utf8 = (text: string) => new TextEncoder().encode(text);

const ownerAddress = (ownerKey: Uint8Array): string =>
  `0x${toHex(keccak_256(secp256k1.getPublicKey(ownerKey, false).slice(1)).slice(-20))}`;

/** The four signed lines and their EIP-191 `personal_sign`, as `0x` + r, s, v. */
export function signConnections(ownerKey: Uint8Array, server: string, nonce: string): { message: string; signature: string } {
  if (!OPAQUE.test(nonce)) throw new ConnectionsError("failed");
  const message = [
    "totalreclaw-connections-v1",
    `server: ${server}`,
    `owner: ${ownerAddress(ownerKey)}`,
    `nonce: ${nonce}`,
  ].join("\n");
  const bytes = utf8(message);
  const prefix = utf8(`\x19Ethereum Signed Message:\n${bytes.length}`);
  const prefixed = new Uint8Array(prefix.length + bytes.length);
  prefixed.set(prefix);
  prefixed.set(bytes, prefix.length);
  const sig = secp256k1.sign(keccak_256(prefixed), ownerKey, { lowS: true });
  return { message, signature: `0x${toHex(sig.toCompactRawBytes())}${(27 + sig.recovery).toString(16)}` };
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

async function answerOf(res: Response): Promise<Record<string, unknown>> {
  if (res.status === 401) throw new ConnectionsError("expired");
  const body: unknown = res.ok ? await res.json().catch(() => null) : null;
  if (typeof body !== "object" || body === null) throw new ConnectionsError("failed");
  return body as Record<string, unknown>;
}

const opaque = (value: unknown): string => {
  if (typeof value !== "string" || !OPAQUE.test(value)) throw new ConnectionsError("failed");
  return value;
};

const post = (url: string, body: unknown) =>
  request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/** Prove ownership with the owner key; returns the short-lived token. */
export async function openConnections(base: string, server: string, ownerKey: Uint8Array): Promise<string> {
  const nonce = opaque((await answerOf(await post(`${base}/connections/challenge`, {}))).nonce);
  const { signature } = signConnections(ownerKey, server, nonce);
  const session = await post(`${base}/connections/session`, { v: 1, owner: ownerAddress(ownerKey), nonce, signature });
  return opaque((await answerOf(session)).token);
}

export async function listConnections(base: string, token: string): Promise<Connection[]> {
  const body = await answerOf(await request(`${base}/connections`, { method: "GET", headers: bearer(token) }));
  if (!Array.isArray(body.connections)) throw new ConnectionsError("failed");
  return body.connections.map((entry) => {
    const { id, assistant, connected_at: at } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !ID.test(id) || typeof at !== "number" || !Number.isSafeInteger(at)) {
      throw new ConnectionsError("failed");
    }
    return { id, assistant: assistantName(assistant), connectedAt: at };
  });
}

/** A connection that is already gone counts as ended. */
export async function endConnection(base: string, token: string, id: string): Promise<void> {
  const res = await request(`${base}/connections/${encodeURIComponent(id)}`, { method: "DELETE", headers: bearer(token) });
  if (res.status === 401) throw new ConnectionsError("expired");
  if (!res.ok && res.status !== 404) throw new ConnectionsError("failed");
}
