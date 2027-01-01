import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { endConnection, listConnections, openConnections, signConnections } from "./connections";
import { MOCK_NONCE, TOKEN, mockConnections, ownerOf } from "./mock-connections.test-util";

const vector = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../tests/parity/fixtures/connections-signature-v1.json"), "utf8"),
) as { private_key: string; owner: string; server: string; nonce: string; message: string; signature: string };

const BASE = "https://enclave-staging.totalreclaw.xyz";
const HOST = "enclave-staging.totalreclaw.xyz";
const key = () => Uint8Array.from(Buffer.from(vector.private_key, "hex"));

afterEach(() => vi.unstubAllGlobals());

describe("the signature", () => {
  it("is an EIP-191 personal_sign of four lines", () => {
    const { message, signature } = signConnections(key(), vector.server, vector.nonce);
    expect(message).toBe(vector.message);
    expect(message.split("\n")).toEqual([
      "totalreclaw-connections-v1",
      `server: ${vector.server}`,
      `owner: ${vector.owner}`,
      `nonce: ${vector.nonce}`,
    ]);
    expect(signature).toBe(vector.signature);
    // Checked the way a server checks it.
    const bytes = new TextEncoder().encode(message);
    const digest = keccak_256(new Uint8Array([...new TextEncoder().encode(`\x19Ethereum Signed Message:\n${bytes.length}`), ...bytes]));
    const raw = Buffer.from(signature.slice(2), "hex");
    const recovered = secp256k1.Signature.fromCompact(raw.subarray(0, 64)).addRecoveryBit(raw[64] - 27).recoverPublicKey(digest);
    expect(ownerOf(recovered.toRawBytes(false))).toBe(vector.owner);
  });

  it.each(["", "short", `${"a".repeat(22)}\nowner: 0x00`, "a".repeat(65), "spaced out nonce value here"])(
    "signs no nonce like %j",
    (nonce) => {
      expect(() => signConnections(key(), HOST, nonce)).toThrow();
    },
  );
});

describe("the requests", () => {
  it("opens a session with a one-time nonce and lists", async () => {
    const server = mockConnections([{ id: "c1", assistant: "grok", connected_at: 1_800_000_000 }]);
    const token = await openConnections(BASE, HOST, key());
    expect(token).toBe(TOKEN);
    expect(await listConnections(BASE, token)).toEqual([{ id: "c1", assistant: "Grok", connectedAt: 1_800_000_000 }]);
    expect(server.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${BASE}/connections/challenge`,
      `POST ${BASE}/connections/session`,
      `GET ${BASE}/connections`,
    ]);
    const sent = JSON.parse(server.calls[1].body) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["nonce", "owner", "signature", "v"]);
    expect(sent.nonce).toBe(MOCK_NONCE);
    expect(server.calls.map((c) => c.body).join("")).not.toContain(vector.private_key);
  });

  it("keeps a connection of an assistant it does not know, without its name", async () => {
    mockConnections([{ id: "c9", assistant: "Somebody", connected_at: 5 }]);
    expect(await listConnections(BASE, TOKEN)).toEqual([{ id: "c9", assistant: null, connectedAt: 5 }]);
  });

  it.each([
    [{ connections: "no" }],
    [{ connections: [{ id: 5, assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "a/../b", assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: "1" }] }],
  ])("refuses a list like %j", async (body) => {
    mockConnections([], { list: () => new Response(JSON.stringify(body)) });
    await expect(listConnections(BASE, TOKEN)).rejects.toMatchObject({ failure: "failed" });
  });

  it("ends one connection; one that is already gone counts as ended", async () => {
    const server = mockConnections([{ id: "c1", assistant: "grok", connected_at: 1 }]);
    await endConnection(BASE, TOKEN, "c1");
    await endConnection(BASE, TOKEN, "c1");
    expect(server.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `DELETE ${BASE}/connections/c1`,
      `DELETE ${BASE}/connections/c1`,
    ]);
    expect(await listConnections(BASE, TOKEN)).toEqual([]);
  });

  it.each([
    [401, "expired"],
    [500, "failed"],
  ])("a %i answer is %s", async (status, failure) => {
    mockConnections([], { list: () => new Response("x", { status }), end: () => new Response("x", { status }) });
    await expect(listConnections(BASE, TOKEN)).rejects.toMatchObject({ failure });
    await expect(endConnection(BASE, TOKEN, "c1")).rejects.toMatchObject({ failure });
  });

  it("no answer is unreachable", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(openConnections(BASE, HOST, key())).rejects.toMatchObject({ failure: "unreachable" });
  });
});
