/**
 * A stand-in for the server's connection list (docs/specs/totalreclaw/hosted-connect.md):
 * the proof, and the sealed requests, opened with its own key. Tests that use it
 * also mock `./dcap`'s `verifyQuote` with `quoteCheckOf`.
 */
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { vi } from "vitest";
import { settingsReportData } from "./attestation";
import { runSettingsCheck } from "./check";
import { buildMockEnclave, MOCK_ENCLAVE_SECRET, MOCK_HOST, MOCK_PROFILE } from "./mock-enclave.test-util";
import { openPairV2WithNodeCrypto, sealPairV2WithNodeCrypto } from "./pair-open.test-util";
import type { VerifiedServer } from "./types";

export const MOCK_NONCE = "bm9uY2Utbm9uY2Utbm9uY2Utbm9uY2U";
export const TOKEN = "dG9rZW4tdG9rZW4tdG9rZW4tdG9rZW4";

export const ownerOf = (uncompressed: Uint8Array) =>
  "0x" + Buffer.from(keccak_256(uncompressed.slice(1)).slice(-20)).toString("hex");

/** What `verifyQuote` says of a quote of this stand-in: its last 64 bytes are the report_data. */
export const quoteCheckOf = async (quote: Uint8Array) => ({
  ok: true as const,
  value: { ...buildMockEnclave().quoteCheck, reportData: quote.slice(-64) },
});

/** The stand-in as the page knows it once its proof passed. */
export async function checkedServer(): Promise<VerifiedServer> {
  const result = await runSettingsCheck(MOCK_HOST, MOCK_PROFILE);
  if (!result.ok) throw new Error(`the stand-in was refused: ${result.error.code}`);
  return result.value;
}

function proofHolds(request: Record<string, unknown>): boolean {
  const { v, owner, nonce, signature } = request as Record<string, string>;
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

/** A reply inside the seal, or (a `Response`) what comes back without one. */
type Answer = () => { status: number; [field: string]: unknown } | Response;

export interface Asked {
  action: string;
  token?: string;
  id?: string;
  [field: string]: unknown;
}

export function mockConnections(
  initial: ServerConnection[],
  answers: { list?: Answer; end?: Answer; session?: Answer; proof?: (url: URL) => Response } = {},
) {
  let connections = [...initial];
  const calls: { method: string; url: string; body: string; auth: string | null }[] = [];
  /** What the server could read in the sealed requests. */
  const asked: Asked[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const ephPub = Buffer.from(buildMockEnclave().att.eph_pub, "base64url");

  function proof(url: URL): Response {
    const { att } = buildMockEnclave();
    const nonce = url.searchParams.get("nonce")!;
    const data = settingsReportData(ephPub, Buffer.from(nonce, "base64url"));
    return json({
      quote: att.quote + Buffer.from(data).toString("hex"),
      event_log: att.event_log,
      compose_hash: att.compose_hash,
      os_image_hash: att.os_image_hash,
      eph_pub: att.eph_pub,
      nonce,
    });
  }

  function reply(request: Asked): { status: number; [field: string]: unknown } | Response {
    if (request.action === "session") {
      if (answers.session) return answers.session();
      return proofHolds(request) ? { status: 200, token: TOKEN, expires_in: 300 } : { status: 401 };
    }
    if (request.token !== TOKEN) return { status: 401 };
    if (request.action === "list") return answers.list?.() ?? { status: 200, connections };
    if (request.action !== "end") return { status: 400 };
    if (answers.end) return answers.end();
    const before = connections.length;
    connections = connections.filter((c) => c.id !== request.id);
    return { status: connections.length < before ? 204 : 404 };
  }

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const auth = new Headers(init.headers).get("authorization");
    calls.push({ method, url, body: String(init.body ?? ""), auth });
    if (url.includes("/connections/proof?")) return answers.proof?.(new URL(url)) ?? proof(new URL(url));
    if (url.endsWith("/connections/challenge")) return json({ v: 1, nonce: MOCK_NONCE });
    if (!url.endsWith("/connections/sealed")) return json({}, 404);
    const sealed = JSON.parse(String(init.body)) as { client_pubkey: string; nonce: string; ciphertext: string };
    const request = JSON.parse(
      openPairV2WithNodeCrypto({
        enclavePrivateKey: MOCK_ENCLAVE_SECRET,
        clientPubB64: sealed.client_pubkey,
        sid: "totalreclaw-settings-request-v1",
        nonceB64: sealed.nonce,
        ciphertextB64: sealed.ciphertext,
      }).toString("utf8"),
    ) as Asked;
    asked.push(request);
    const answer = reply(request);
    if (answer instanceof Response) return answer;
    return json(
      sealPairV2WithNodeCrypto({
        enclavePrivateKey: MOCK_ENCLAVE_SECRET,
        clientPubB64: sealed.client_pubkey,
        sid: "totalreclaw-settings-reply-v1",
        plaintext: JSON.stringify(answer),
      }),
    );
  });
  return {
    calls,
    asked,
    left: () => connections,
    add: (c: ServerConnection) => connections.push(c),
    remove: (c: ServerConnection) => (connections = connections.filter((one) => one !== c)),
  };
}
