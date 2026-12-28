// @vitest-environment node
/**
 * Keyed search tags in the app (index scheme 1): the keys and tags equal the
 * shared vectors of the other clients, a rewrite sends nothing unkeyed, the
 * stored format is checked first, and a refusal is said in plain words.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Core } from "./wasm";
import type { SessionKeys, TagKeys, VaultItem } from "./types";

let core: Core;
/** What the write path gave the core encoders. */
let encoded: { facts: string[]; factBytes: Uint8Array[]; tombstones: string[] };

vi.mock("./wasm", () => ({
  loadCore: async () => ({
    ...core,
    encodeFactProtobufKeyed: (json: string) => {
      const bytes = core.encodeFactProtobufKeyed(json);
      encoded.facts.push(json);
      encoded.factBytes.push(bytes);
      return bytes;
    },
    encodeTombstoneProtobufKeyed: (id: string, owner: string) => {
      encoded.tombstones.push(id);
      return core.encodeTombstoneProtobufKeyed(id, owner);
    },
    encodeFactProtobuf: () => {
      throw new Error("unkeyed encoder used");
    },
    encodeTombstoneProtobuf: () => {
      throw new Error("unkeyed encoder used");
    },
  }),
}));

import { batchDeleteFacts, deleteFact, exportAllFacts, fetchFactWireFields, retypeFact, setFactScope, setPinStatus } from "./api";
import { deriveSessionKeys, encryptBlob } from "./crypto";
import { keyedIndex } from "./tags";
import { NotConfirmed, relayRefusal, TOO_OLD, writeFailure } from "./relay";
// Loaded here, one at a time: api.ts imports it together with "./wasm", and that
// race can give it the real core instead of the mock.
import "./userop";
import { PageError } from "./pageError";

const vectors = JSON.parse(
  readFileSync(new URL("../../../tests/parity/fixtures/keyed-blind-indices-v1.json", import.meta.url), "utf8"),
) as {
  meta: { mnemonic: string; encryption_key_hex: string; dedup_key_hex: string; lsh_seed_hex: string };
  lsh_640: {
    embedding_f32_b64: string;
    stored_f16_b64: string;
    keyed_tags_f32_sorted: string[];
    keyed_tags_stored_sorted: string[];
  };
  stem_vectors: Array<{ name: string; text: string; tags: string[] }>;
  entity_vectors: Array<{ name: string; tag: string }>;
  fp_v2: Array<{ text: string; fp: string }>;
};

const bytes = (hex: string) => new Uint8Array(Buffer.from(hex, "hex"));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const tagKeys: TagKeys = { lshSeed: bytes(vectors.meta.lsh_seed_hex), dedupKey: bytes(vectors.meta.dedup_key_hex) };
const OWNER = "0x2c0cf74b2b76110708ca431796367779e3738250";
const KEYS: SessionKeys & { tagKeys: TagKeys } = {
  bearer: "ab".repeat(32),
  encryptionKey: bytes(vectors.meta.encryption_key_hex),
  eoaAddress: "",
  walletAddress: OWNER,
  chainId: 100,
  tagKeys,
};
const EMBEDDING = Array.from({ length: 640 }, (_, i) => Math.sin(i + 1));
const stored = (payload: string) => encryptBlob(payload, KEYS.encryptionKey);

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const dir = dirname(require.resolve("@totalreclaw/core/web"));
  core = (await import("@totalreclaw/core/web")) as unknown as Core;
  (core as unknown as { initSync: (m: { module: Uint8Array }) => void }).initSync({
    module: readFileSync(join(dir, "totalreclaw_core_bg.wasm")),
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("keys", () => {
  it("a phrase entry derives the same tag keys as core and the other clients", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ smart_account: OWNER })));
    const sk = await deriveSessionKeys(vectors.meta.mnemonic, "http://relay.invalid");
    const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
    expect(hex(sk.encryptionKey)).toBe(vectors.meta.encryption_key_hex);
    expect(hex(sk.tagKeys!.lshSeed)).toBe(vectors.meta.lsh_seed_hex);
    expect(hex(sk.tagKeys!.dedupKey)).toBe(vectors.meta.dedup_key_hex);
    expect(core.deriveLshSeed(vectors.meta.mnemonic, core.deriveKeysFromMnemonic(vectors.meta.mnemonic).salt)).toBe(
      vectors.meta.lsh_seed_hex,
    );
  });
});

describe("keyedIndex", () => {
  const claim = (text: string, entities?: Array<{ name: string }>) => JSON.stringify({ text, entities });

  it("word tags and fingerprints equal the shared vectors", () => {
    for (const v of vectors.stem_vectors) {
      expect(keyedIndex(core, claim(v.text), undefined, KEYS).blindIndices, v.name).toEqual(
        [...new Set(v.tags)].sort(),
      );
    }
    for (const v of vectors.fp_v2) {
      expect(keyedIndex(core, claim(v.text), undefined, KEYS).contentFp).toBe(v.fp);
    }
  });

  it("entity names give the shared entity tags", () => {
    for (const v of vectors.entity_vectors) {
      expect(keyedIndex(core, claim("", [{ name: v.name }]), undefined, KEYS).blindIndices).toEqual([v.tag]);
    }
  });

  const hasherTags = () => {
    const hasher = new core.WasmLshHasher(vectors.meta.lsh_seed_hex, 640);
    return hasher.hashKeyed(Float64Array.from(Float32Array.from(EMBEDDING))) as string[];
  };
  const f32 = Buffer.from(Float32Array.from(EMBEDDING).buffer).toString("base64");

  it.each([
    ["JSON array", JSON.stringify(EMBEDDING)],
    ["f32 binary", f32],
  ])("a stored %s vector gives the similarity tags", (_name, payload) => {
    const got = keyedIndex(core, claim(""), stored(payload), KEYS).blindIndices;
    expect(got).toEqual([...hasherTags()].sort());
    expect(got).toHaveLength(20);
  });

  it("a stored f16 vector, the form clients write, gives similarity tags", () => {
    const payload = core.encodeEmbeddingCanonical(Float32Array.from(EMBEDDING));
    expect(keyedIndex(core, claim(""), stored(payload), KEYS).blindIndices).toHaveLength(20);
  });

  // The other clients hash the f32 vector before they store it as f16. The app
  // only has the stored copy. Both lists come from the independent generator.
  it("the shared 640-value vector: the app's tags beside the writers' tags", () => {
    const v = vectors.lsh_640;
    const f32s = new Float32Array(new Uint8Array(Buffer.from(v.embedding_f32_b64, "base64")).buffer);
    expect(core.encodeEmbeddingCanonical(f32s)).toBe(v.stored_f16_b64);
    const hasher = new core.WasmLshHasher(vectors.meta.lsh_seed_hex, 640);
    expect((hasher.hashKeyed(Float64Array.from(f32s)) as string[]).sort()).toEqual(v.keyed_tags_f32_sorted);
    const app = keyedIndex(core, claim(""), stored(v.stored_f16_b64), KEYS).blindIndices;
    expect(app).toEqual(v.keyed_tags_stored_sorted);
    expect(app.filter((t) => v.keyed_tags_f32_sorted.includes(t)).length).toBeGreaterThanOrEqual(19);
  });

  it("reads the form the other clients store: core's base64 ciphertext", () => {
    const key = Buffer.from(KEYS.encryptionKey).toString("hex");
    const encrypted = core.encrypt(core.encodeEmbeddingCanonical(Float32Array.from(EMBEDDING)), key);
    expect(keyedIndex(core, claim(""), encrypted, KEYS).blindIndices).toHaveLength(20);
  });

  it.each([
    ["not a vector", stored("junk")],
    ["another size", stored(JSON.stringify([1, 2, 3]))],
    ["not decryptable", "00".repeat(64)],
  ])("a stored vector that is %s refuses the write", (_name, encrypted) => {
    expect(() => keyedIndex(core, claim("dark mode"), encrypted, KEYS)).toThrow(
      "This memory cannot be changed here. Ask your agent to change it. Nothing was changed.",
    );
  });
});

// ---------------------------------------------------------------------------
// The whole write against a fake relay: what leaves the app.
// ---------------------------------------------------------------------------

const TEXT = "The user prefers PostgreSQL for the new project";
const CLAIM = {
  id: "old-1",
  text: TEXT,
  type: "preference" as const,
  source: "user" as const,
  created_at: "2026-07-01T00:00:00.000Z",
  schema_version: "1.0" as const,
  entities: [{ name: "PostgreSQL", type: "tool" as const }],
};

function item(): VaultItem {
  return {
    id: "old-1",
    claim: CLAIM,
    type: "preference",
    pinned: false,
    createdAt: new Date(CLAIM.created_at),
    rawBlob: encryptBlob(JSON.stringify(CLAIM), KEYS.encryptionKey),
    blindIndices: [sha("postgresql")], // an old-format tag: it must not be copied
    decayScore: 1,
    isActive: true,
  };
}

interface Sent {
  path: string;
  headers: Record<string, string>;
  body: { query?: string; method?: string; params?: Array<Record<string, string>> };
}

function fakeRelay(
  row: Record<string, unknown> | null,
  refuse?: { path: string; status: number; body: unknown },
  answers: Record<string, unknown> = {},
) {
  const sent: Sent[] = [];
  encoded = { facts: [], factBytes: [], tombstones: [] };
  const price = { maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x3b9aca00" };
  const sponsor = {
    callGasLimit: "0x30000",
    verificationGasLimit: "0x40000",
    preVerificationGas: "0x10000",
    paymaster: "0x2222222222222222222222222222222222222222",
    paymasterData: "0x01",
    paymasterVerificationGasLimit: "0x20000",
    paymasterPostOpGasLimit: "0x1000",
  };
  const rpc: Record<string, unknown> = {
    pimlico_getUserOperationGasPrice: { fast: price },
    eth_getCode: "0x6001",
    eth_call: "0x0",
    eth_estimateUserOperationGas: {},
    pm_sponsorUserOperation: sponsor,
    eth_sendUserOperation: `0x${"e".repeat(64)}`,
    eth_getUserOperationReceipt: { success: true, receipt: { transactionHash: "0xabc" } },
    ...answers,
  };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(init.body as string) : {};
    sent.push({ path, headers: (init?.headers ?? {}) as Record<string, string>, body });
    if (refuse && path === refuse.path) return new Response(JSON.stringify(refuse.body), { status: refuse.status });
    if (path === "/v1/billing/status") {
      return Response.json({ chain_id: 100, data_edge_address: "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6" });
    }
    if (path === "/v1/subgraph") return Response.json({ data: { facts: row ? [row] : [] } });
    return Response.json({ jsonrpc: "2.0", id: 1, result: rpc[body.method as string] });
  });
  const userOps = () => sent.filter((s) => s.body.method === "eth_sendUserOperation");
  return { sent, userOps };
}

const sign = async (hash: string) => core.signUserOp(hash, "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727");
const row = (extra: Record<string, unknown> = {}) => ({
  id: "old-1",
  owner: OWNER,
  isActive: true,
  indexScheme: 1,
  encryptedEmbedding: stored(JSON.stringify(EMBEDDING)),
  ...extra,
});

function assertHeaders(sent: Sent[]) {
  for (const s of sent) {
    const guarded = s.path === "/v1/subgraph" || s.path === "/v1/bundler";
    expect(s.headers["X-TotalReclaw-Index-Scheme"], s.path).toBe(guarded ? "1" : undefined);
  }
}

describe("a rewrite", () => {
  it("sends keyed rows built from the memory, with the header on every guarded request", async () => {
    const relay = fakeRelay(row());
    const res = await setPinStatus(item(), "pinned", KEYS, sign);
    expect(res.idempotent).toBe(false);
    assertHeaders(relay.sent);

    expect(encoded.tombstones).toEqual(["old-1"]);
    expect(encoded.facts).toHaveLength(1);
    const fact = JSON.parse(encoded.facts[0]);
    const expected = keyedIndex(core, JSON.stringify(CLAIM), row().encryptedEmbedding, KEYS);
    expect(fact.blind_indices).toEqual(expected.blindIndices);
    expect(fact.content_fp).toBe(expected.contentFp);
    for (const word of TEXT.toLowerCase().split(" ")) expect(fact.blind_indices).not.toContain(sha(word));

    const [userOp] = relay.userOps();
    const callData = userOp.body.params![0].callData;
    const factHex = Buffer.from(encoded.factBytes[0]).toString("hex");
    expect(factHex.endsWith("7001") || factHex.includes("7001")).toBe(true);
    expect(callData).toContain(factHex);
  });

  // 2025-03-04T09:30:00Z, in the seconds the index answers with.
  const FIRST = "1741080600";

  it.each([
    ["pin", () => setPinStatus(item(), "pinned", KEYS, sign)],
    ["unpin", () => setPinStatus({ ...item(), claim: { ...CLAIM, pin_status: "pinned" } }, "unpinned", KEYS, sign)],
    ["retype", () => retypeFact(item(), "claim", KEYS, sign)],
    ["set-scope", () => setFactScope(item(), "work", KEYS, sign)],
  ])("%s sends one keyed row with the old record's date", async (_name, write) => {
    const relay = fakeRelay(row({ createdAt: FIRST }));
    await write();
    expect(encoded.tombstones).toEqual(["old-1"]);
    expect(encoded.facts).toHaveLength(1);
    expect(relay.userOps()).toHaveLength(1);
    const fact = JSON.parse(encoded.facts[0]);
    expect(fact.timestamp).toBe("2025-03-04T09:30:00.000Z");
    expect(fact.blind_indices.length).toBeGreaterThan(20);
    expect(fact.content_fp).toMatch(/^[0-9a-f]{64}$/);
    assertHeaders(relay.sent);
  });

  it("a batch delete writes one keyed tombstone each in one operation", async () => {
    const relay = fakeRelay(null);
    await batchDeleteFacts(["old-1", "old-2"], KEYS, sign);
    expect(encoded.tombstones).toEqual(["old-1", "old-2"]);
    expect(relay.userOps()).toHaveLength(1);
    assertHeaders(relay.sent);
  });

  it("a row without a usable date is written with the time now", async () => {
    fakeRelay(row({ createdAt: "junk" }));
    const before = Date.now();
    await setPinStatus(item(), "pinned", KEYS, sign);
    expect(Date.parse(JSON.parse(encoded.facts[0]).timestamp)).toBeGreaterThanOrEqual(before);
  });

  it.each([
    ["its own date", CLAIM.created_at, CLAIM.created_at],
    ["no date inside", "", "2025-03-04T09:30:00.000Z"],
  ])("a rewritten memory with %s keeps the first date", async (_name, inside, want) => {
    fakeRelay(row({ createdAt: FIRST }));
    const old = { ...item(), rawBlob: encryptBlob(JSON.stringify({ ...CLAIM, created_at: inside }), KEYS.encryptionKey) };
    const res = await setPinStatus(old, "pinned", KEYS, sign);
    expect(res.newClaim!.created_at).toBe(want);
  });

  it.each([
    ["a malformed row", { data: { facts: [{ id: "old-1" }] } }],
    ["two rows that disagree", { data: { facts: [row(), row({ isActive: false })] } }],
    ["no data", {}],
  ])("%s reads as not confirmed", async (_name, answer) => {
    vi.stubGlobal("fetch", async () => Response.json(answer));
    await expect(fetchFactWireFields(KEYS, "old-1")).rejects.toThrow(
      "This cannot be done right now. Nothing was changed.",
    );
  });

  it("retype goes the same way", async () => {
    fakeRelay(row());
    await retypeFact(item(), "claim", KEYS, sign);
    expect(encoded.facts).toHaveLength(1);
    expect(JSON.parse(encoded.facts[0]).blind_indices.length).toBeGreaterThan(20);
  });

  it.each([
    ["an unmarked row", { indexScheme: 0 }, /older version/],
    ["no scheme", { indexScheme: null }, /older version/],
    ["an unknown scheme", { indexScheme: 2 }, /cannot be done right now/],
    ["a removed row", { isActive: false }, /no longer active/],
  ])("%s is not rewritten: nothing is signed or sent", async (_name, extra, message) => {
    const relay = fakeRelay(row(extra));
    const mustNotSign = vi.fn();
    await expect(setPinStatus(item(), "pinned", KEYS, mustNotSign)).rejects.toThrow(message);
    expect(mustNotSign).not.toHaveBeenCalled();
    expect(relay.sent.map((s) => s.path)).toEqual(["/v1/subgraph"]);
  });

  it("an index without the field reads as not confirmed", async () => {
    encoded = { facts: [], factBytes: [], tombstones: [] };
    vi.stubGlobal("fetch", async () => Response.json({ errors: [{ message: "Type `Fact` has no field `indexScheme`" }] }));
    await expect(fetchFactWireFields(KEYS, "old-1")).rejects.toThrow(/cannot be done right now/);
  });

  it("without the tag keys it asks for the phrase, before any request", async () => {
    const relay = fakeRelay(row());
    const { tagKeys: _none, ...withoutTagKeys } = KEYS;
    await expect(setPinStatus(item(), "pinned", withoutTagKeys, sign)).rejects.toThrow(/Use recovery phrase instead/);
    expect(relay.sent).toEqual([]);
  });

  it("forget needs no tag keys and writes a keyed tombstone", async () => {
    const relay = fakeRelay(row());
    const { tagKeys: _none, ...withoutTagKeys } = KEYS;
    await deleteFact("old-1", withoutTagKeys, sign);
    expect(encoded.tombstones).toEqual(["old-1"]);
    expect(relay.userOps()).toHaveLength(1);
    assertHeaders(relay.sent);
  });
});

describe("reads", () => {
  it("send the header and do not depend on the new subgraph field", async () => {
    const relay = fakeRelay(null);
    await exportAllFacts(KEYS);
    await exportAllFacts(KEYS, undefined, { includeInactive: true });
    assertHeaders(relay.sent);
    for (const s of relay.sent) expect(s.body.query).not.toContain("indexScheme");
  });
});

describe("a refusal by the relay", () => {
  const tooOld = { error_code: "client_unsupported", message: "Update TotalReclaw." };

  it("an out-of-date app says so on a read", async () => {
    fakeRelay(null, { path: "/v1/subgraph", status: 426, body: tooOld });
    await expect(exportAllFacts(KEYS)).rejects.toThrow(TOO_OLD);
  });

  it("and on a write", async () => {
    fakeRelay(row(), { path: "/v1/bundler", status: 426, body: tooOld });
    await expect(setPinStatus(item(), "pinned", KEYS, sign)).rejects.toThrow(TOO_OLD);
  });

  it.each([
    ["payload_too_large", /too large/],
    ["payload_undecodable", /could not read/],
  ])("a 400 %s says that nothing was changed", async (error_code, message) => {
    fakeRelay(row(), { path: "/v1/bundler", status: 400, body: { error_code } });
    await expect(deleteFact("old-1", KEYS, sign)).rejects.toThrow(message);
  });

  it("several deletes that are too large say to delete fewer", async () => {
    const refuse = { path: "/v1/bundler", status: 400, body: { error_code: "payload_too_large" } };
    fakeRelay(null, refuse);
    await expect(batchDeleteFacts(["old-1", "old-2"], KEYS, sign)).rejects.toThrow(
      "Nothing was changed: these are too many memories at once. Delete fewer.",
    );
    await expect(batchDeleteFacts(["old-1"], KEYS, sign)).rejects.toThrow(/this memory is too large/);
  });

  it("an operation without a good receipt says to look again before a repeat", async () => {
    fakeRelay(row(), undefined, { eth_getUserOperationReceipt: { success: false } });
    const later = "is not confirmed yet. Look again in a few minutes before you repeat it.";
    await expect(deleteFact("old-1", KEYS, sign)).rejects.toThrow(`The delete ${later}`);
    await expect(batchDeleteFacts(["old-1", "old-2"], KEYS, sign)).rejects.toThrow(`The delete ${later}`);
    const failed = await setPinStatus(item(), "pinned", KEYS, sign).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(NotConfirmed);
    expect(writeFailure("Couldn’t update that pin", failed)).toBe(`The update ${later}`);
    expect(writeFailure("Couldn’t update that pin", new PageError("No."))).toBe("Couldn’t update that pin: No.");
  }, 20_000);

  it("no other answer is one of these", () => {
    expect(relayRefusal("subgraph", 426, "Upgrade Required")).toBeNull();
    expect(relayRefusal("subgraph", 426, "{}")).toBeNull();
    expect(relayRefusal("subgraph", 403, JSON.stringify(tooOld))).toBeNull();
    expect(relayRefusal("subgraph", 400, JSON.stringify({ error_code: "payload_too_large" }))).toBeNull();
    expect(relayRefusal("bundler", 400, JSON.stringify({ error_code: "toString" }))).toBeNull();
  });
});
