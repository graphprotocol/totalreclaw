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
const withKey = <R>(fn: (k: Uint8Array) => Promise<R>) => fn(key());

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
    const token = await openConnections(BASE, HOST, withKey);
    expect(token).toBe(TOKEN);
    expect(await listConnections(BASE, token)).toEqual([
      { id: "c1", assistant: "Grok", connectedAt: 1_800_000_000, lastUsedAt: null },
    ]);
    expect(server.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${BASE}/connections/challenge`,
      `POST ${BASE}/connections/session`,
      `GET ${BASE}/connections`,
    ]);
    const sent = JSON.parse(server.calls[1].body) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["nonce", "owner", "signature", "v"]);
    expect(sent.nonce).toBe(MOCK_NONCE);
    expect(sent.v).toBe(1);
    expect(sent.owner).toBe(vector.owner);
    expect(sent.signature).toBe(signConnections(key(), HOST, MOCK_NONCE).signature);
    expect(server.calls.map((c) => c.body).join("")).not.toContain(vector.private_key);
  });

  it("keeps a connection of an assistant it does not know, without its name", async () => {
    mockConnections([{ id: "c9", assistant: "Somebody", connected_at: 5 }]);
    expect(await listConnections(BASE, TOKEN)).toEqual([{ id: "c9", assistant: null, connectedAt: 5, lastUsedAt: null }]);
  });

  // A server without the field, or an odd value, loses the date only.
  it.each([
    [1_800_000_500, 1_800_000_500],
    [undefined, null],
    ["1800000500", null],
    [1_800_000_500_000, null],
    [-1, null],
  ])("reads the time of last use %j as %j", async (sent, lastUsedAt) => {
    mockConnections([{ id: "c1", assistant: "grok", connected_at: 1_800_000_000, last_used_at: sent }]);
    expect(await listConnections(BASE, TOKEN)).toMatchObject([{ lastUsedAt }]);
  });

  it.each([
    [{ connections: "no" }],
    [{ connections: [{ id: 5, assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "a/../b", assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: "1" }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: 1_800_000_000_000 }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: 1 }, { id: "c1", assistant: "muse", connected_at: 2 }] }],
  ])("refuses a list like %j", async (body) => {
    mockConnections([], { list: () => new Response(JSON.stringify(body)) });
    await expect(listConnections(BASE, TOKEN)).rejects.toMatchObject({ failure: "failed" });
  });

  it.each([200, 202])("a %i answer to a delete does not count as ended", async (status) => {
    mockConnections([], { end: () => new Response("<html>", { status }) });
    await expect(endConnection(BASE, TOKEN, "c1")).rejects.toMatchObject({ failure: "failed" });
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
    await expect(openConnections(BASE, HOST, withKey)).rejects.toMatchObject({ failure: "unreachable" });
  });

  it("the key is held for the signature only, not while the session is opened", async () => {
    const server = mockConnections([]);
    let requestsWhileHeld = 0;
    await openConnections(BASE, HOST, async (fn) => {
      const out = await fn(key());
      requestsWhileHeld = server.calls.length;
      return out;
    });
    expect(requestsWhileHeld).toBe(1);
    expect(server.calls).toHaveLength(2);
  });

  it("a refused proof is a failure, not an expired session", async () => {
    mockConnections([], { session: () => new Response("{}", { status: 401 }) });
    await expect(openConnections(BASE, HOST, withKey)).rejects.toMatchObject({ failure: "failed" });
  });
});

describe("the key of a connection", () => {
  const list = async (key: unknown) => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ connections: [{ id: "a", assistant: "grok", connected_at: 1_700_000_000, key }] })),
    );
    return listConnections("https://server.test", "t".repeat(32));
  };

  it("is read when the server names it, and left out when not", async () => {
    const key = `0x${"Ab".repeat(20)}`;
    expect((await list(key))[0].key).toBe(key);
    expect((await list(undefined))[0]).not.toHaveProperty("key");
  });

  it.each(["0x12", "ab".repeat(20), 5, null])("refuses the list for %j", async (key) => {
    await expect(list(key)).rejects.toThrow("connections: failed");
  });
});
