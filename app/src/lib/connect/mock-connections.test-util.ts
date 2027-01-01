/** A stand-in for the server's connection list (docs/specs/totalreclaw/hosted-connect.md). */
import { keccak_256 } from "@noble/hashes/sha3";
import { vi } from "vitest";

export const MOCK_NONCE = "bm9uY2Utbm9uY2Utbm9uY2Utbm9uY2U";
export const TOKEN = "dG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4";

export const ownerOf = (uncompressed: Uint8Array) =>
  "0x" + Buffer.from(keccak_256(uncompressed.slice(1)).slice(-20)).toString("hex");

export interface ServerConnection {
  id: string;
  assistant: string;
  connected_at: number;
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
    if (url.endsWith("/connections/session")) return answers.session?.() ?? json({ v: 1, token: TOKEN, expires_in: 300 });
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
  return { calls, left: () => connections };
}
