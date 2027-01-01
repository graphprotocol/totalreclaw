/** A stand-in for the server's connection list (docs/specs/totalreclaw/hosted-connect.md). */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { vi } from "vitest";

export const MOCK_NONCE = "bm9uY2Utbm9uY2Utbm9uY2Utbm9uY2U";
export const TOKEN = "dG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4";

export const ownerOf = (uncompressed: Uint8Array) =>
  "0x" + Buffer.from(keccak_256(uncompressed.slice(1)).slice(-20)).toString("hex");

function proofHolds(body: string): boolean {
  const { v, owner, nonce, signature } = JSON.parse(body) as Record<string, string>;
  if (String(v) !== "1" || nonce !== MOCK_NONCE) return false;
  const message = new TextEncoder().encode(
    `totalreclaw-connections-v1\nserver: enclave-staging.totalreclaw.xyz\nowner: ${owner}\nnonce: ${nonce}`,
  );
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${message.length}`);
  const raw = Uint8Array.from(Buffer.from(signature.slice(2), "hex"));
  const key = secp256k1.Signature.fromCompact(raw.subarray(0, 64))
    .addRecoveryBit(raw[64] - 27)
    .recoverPublicKey(keccak_256(new Uint8Array([...prefix, ...message])));
  return ownerOf(key.toRawBytes(false)) === owner;
}

export interface ServerConnection {
  id: string;
  assistant: string;
  connected_at: number;
  last_used_at?: unknown;
  key?: string;
}

export function mockConnections(
  initial: ServerConnection[],
  answers: { list?: () => Response; end?: () => Response; session?: () => Response } = {},
) {
  let connections = [...initial];
  const calls: { method: string; url: string; body: string; auth: string | null }[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ method, url, body: String(init.body ?? ""), auth });
    if (url.endsWith("/connections/challenge")) return json({ v: 1, nonce: MOCK_NONCE });
    if (url.endsWith("/connections/session")) {
      if (answers.session) return answers.session();
      return proofHolds(String(init.body)) ? json({ v: 1, token: TOKEN, expires_in: 300 }) : json({}, 401);
    }
    if (auth !== `Bearer ${TOKEN}`) return json({}, 401);
    if (method === "GET" && url.endsWith("/connections")) return answers.list?.() ?? json({ connections });
    if (method === "DELETE") {
      if (answers.end) return answers.end();
      const id = decodeURIComponent(url.split("/").pop()!);
      const before = connections.length;
      connections = connections.filter((c) => c.id !== id);
      return new Response(null, { status: connections.length < before ? 204 : 404 });
    }
    return json({}, 404);
  });
  return {
    calls,
    left: () => connections,
    add: (c: ServerConnection) => connections.push(c),
    remove: (c: ServerConnection) => (connections = connections.filter((one) => one !== c)),
  };
}
