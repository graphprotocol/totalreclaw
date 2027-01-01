import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("./dcap", () => ({ verifyQuote: vi.fn(), fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })) }));

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { endConnection, listConnections, openConnections, signConnections } from "./connections";
import { verifyQuote } from "./dcap";
import { MOCK_NONCE, TOKEN, checkedServer, mockConnections, ownerOf, quoteCheckOf } from "./mock-connections.test-util";
import type { VerifiedServer } from "./types";

const vector = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../tests/parity/fixtures/connections-signature-v1.json"), "utf8"),
) as { private_key: string; owner: string; server: string; nonce: string; message: string; signature: string };

const BASE = "https://enclave-staging.totalreclaw.xyz";
const HOST = "enclave-staging.totalreclaw.xyz";
const key = () => Uint8Array.from(Buffer.from(vector.private_key, "hex"));
const withKey = <R>(fn: (k: Uint8Array) => Promise<R>) => fn(key());

vi.mocked(verifyQuote).mockImplementation(quoteCheckOf);

afterEach(() => vi.unstubAllGlobals());

/** A stand-in with its proof checked, and the requests after that. */
async function mockServer(...args: Parameters<typeof mockConnections>) {
  const mock = mockConnections(...args);
  const server = await checkedServer();
  mock.calls.length = 0;
  return { ...mock, server };
}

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
    const mock = await mockServer([{ id: "c1", assistant: "grok", connected_at: 1_800_000_000 }]);
    const token = await openConnections(mock.server, withKey);
    expect(token).toBe(TOKEN);
    expect(await listConnections(mock.server, token)).toEqual([
      { id: "c1", assistant: "Grok", connectedAt: 1_800_000_000, lastUsedAt: null },
    ]);
    expect(mock.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${BASE}/connections/challenge`,
      `POST ${BASE}/connections/sealed`,
      `POST ${BASE}/connections/sealed`,
    ]);
    const sent = mock.asked[0];
    expect(Object.keys(sent).sort()).toEqual(["action", "nonce", "owner", "signature", "v"]);
    expect(sent.action).toBe("session");
    expect(sent.nonce).toBe(MOCK_NONCE);
    expect(sent.v).toBe(1);
    expect(sent.owner).toBe(vector.owner);
    expect(sent.signature).toBe(signConnections(key(), HOST, MOCK_NONCE).signature);
    expect(mock.asked[1]).toEqual({ v: 1, action: "list", token: TOKEN });
  });

  it("sends the signature and the token only sealed, and the key never", async () => {
    const mock = await mockServer([{ id: "c1", assistant: "grok", connected_at: 1 }]);
    await openConnections(mock.server, withKey);
    await listConnections(mock.server, TOKEN);
    await endConnection(mock.server, TOKEN, "c1");
    const seen = mock.calls.map((c) => `${c.url} ${c.body} ${c.auth ?? ""}`).join("\n");
    for (const secret of [TOKEN, signConnections(key(), HOST, MOCK_NONCE).signature, vector.owner, vector.private_key]) {
      expect(seen).not.toContain(secret);
    }
  });

  it("sends nothing to a server that no check gave", async () => {
    const mock = await mockServer([]);
    const copy = { ...mock.server } as VerifiedServer;
    await expect(openConnections(copy, withKey)).rejects.toThrow("not a checked server");
    await expect(listConnections(copy, TOKEN)).rejects.toThrow("not a checked server");
    await expect(endConnection(copy, TOKEN, "c1")).rejects.toThrow("not a checked server");
    expect(mock.calls).toHaveLength(0);
  });

  it("keeps a connection of an assistant it does not know, without its name", async () => {
    const { server } = await mockServer([{ id: "c9", assistant: "Somebody", connected_at: 5 }]);
    expect(await listConnections(server, TOKEN)).toEqual([{ id: "c9", assistant: null, connectedAt: 5, lastUsedAt: null }]);
  });

  // A server without the field, or an odd value, loses the date only.
  it.each([
    [1_800_000_500, 1_800_000_500],
    [undefined, null],
    ["1800000500", null],
    [1_800_000_500_000, null],
    [-1, null],
  ])("reads the time of last use %j as %j", async (sent, lastUsedAt) => {
    const { server } = await mockServer([{ id: "c1", assistant: "grok", connected_at: 1_800_000_000, last_used_at: sent }]);
    expect(await listConnections(server, TOKEN)).toMatchObject([{ lastUsedAt }]);
  });

  it.each([
    [{ connections: "no" }],
    [{ connections: [{ id: 5, assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "a/../b", assistant: "grok", connected_at: 1 }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: "1" }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: 1_800_000_000_000 }] }],
    [{ connections: [{ id: "c1", assistant: "grok", connected_at: 1 }, { id: "c1", assistant: "muse", connected_at: 2 }] }],
  ])("refuses a list like %j", async (body) => {
    const { server } = await mockServer([], { list: () => ({ status: 200, ...body }) });
    await expect(listConnections(server, TOKEN)).rejects.toMatchObject({ failure: "failed" });
  });

  it.each([200, 202])("a %i reply to an end does not count as ended", async (status) => {
    const { server } = await mockServer([], { end: () => ({ status }) });
    await expect(endConnection(server, TOKEN, "c1")).rejects.toMatchObject({ failure: "failed" });
  });

  it("ends one connection; one that is already gone counts as ended", async () => {
    const mock = await mockServer([{ id: "c1", assistant: "grok", connected_at: 1 }]);
    await endConnection(mock.server, TOKEN, "c1");
    await endConnection(mock.server, TOKEN, "c1");
    expect(mock.asked).toEqual([
      { v: 1, action: "end", token: TOKEN, id: "c1" },
      { v: 1, action: "end", token: TOKEN, id: "c1" },
    ]);
    expect(await listConnections(mock.server, TOKEN)).toEqual([]);
  });

  it.each([
    [401, "expired"],
    [500, "failed"],
    [503, "failed"],
  ])("a %i reply is %s", async (status, failure) => {
    const { server } = await mockServer([], { list: () => ({ status }), end: () => ({ status }) });
    await expect(listConnections(server, TOKEN)).rejects.toMatchObject({ failure });
    await expect(endConnection(server, TOKEN, "c1")).rejects.toMatchObject({ failure });
  });

  // Only a sealed reply can say that something happened.
  it.each([
    ["a bare 204", () => new Response(null, { status: 204 }), "failed"],
    ["a bare 404", () => new Response("{}", { status: 404 }), "failed"],
    ["a reply in the clear", () => new Response(JSON.stringify({ status: 204 })), "failed"],
    ["a reply sealed with another key", () => new Response(JSON.stringify({ nonce: "a".repeat(16), ciphertext: "b".repeat(40) })), "failed"],
    ["a server that has started again", () => new Response("{}", { status: 409 }), "expired"],
  ])("%s does not end a connection", async (_name, end, failure) => {
    const { server } = await mockServer([], { end });
    await expect(endConnection(server, TOKEN, "c1")).rejects.toMatchObject({ failure });
  });

  it("no answer is unreachable", async () => {
    const { server } = await mockServer([]);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(openConnections(server, withKey)).rejects.toMatchObject({ failure: "unreachable" });
  });

  it("the key is held for the signature only, not while the session is opened", async () => {
    const mock = await mockServer([]);
    let requestsWhileHeld = 0;
    await openConnections(mock.server, async (fn) => {
      const out = await fn(key());
      requestsWhileHeld = mock.calls.length;
      return out;
    });
    expect(requestsWhileHeld).toBe(1);
    expect(mock.calls).toHaveLength(2);
  });

  it("a refused signature is a failure, not an expired session", async () => {
    const { server } = await mockServer([], { session: () => ({ status: 401 }) });
    await expect(openConnections(server, withKey)).rejects.toMatchObject({ failure: "failed" });
  });
});

describe("the key of a connection", () => {
  const list = async (key: unknown) => {
    const connections = [{ id: "a", assistant: "grok", connected_at: 1_700_000_000, key }];
    const { server } = await mockServer([], { list: () => ({ status: 200, connections }) });
    return listConnections(server, TOKEN);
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
