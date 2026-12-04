import { describe, it, expect, vi, afterEach } from "vitest";
import {
  toPayloadId,
  toSubgraphId,
  toWriteId,
  lookupIds,
  selectFactRow,
} from "./factId";
import {
  fetchFactWireFields,
  subgraphFactsToRawFacts,
  batchDeleteFacts,
  deleteFact,
  setPinStatus,
} from "./api";
import type { SessionKeys, SubgraphFact, VaultItem } from "./types";

const OWNER = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const LOWER = OWNER.toLowerCase();
const OTHER = "0x1111111111111111111111111111111111111111";
const PID = "9f2c1c0e-7a64-4d52-a1f3-0c6a2f5e8b11";

describe("fact id helpers (same rules as core fact_id.rs)", () => {
  it("toSubgraphId accepts both forms, any case, and is idempotent", () => {
    const want = `${LOWER}:${PID}`;
    expect(toSubgraphId(OWNER, PID)).toBe(want);
    expect(toSubgraphId(OWNER, `${LOWER}:${PID}`)).toBe(want);
    expect(toSubgraphId(OWNER, `${OWNER}:${PID}`)).toBe(want);
    expect(toSubgraphId(LOWER, `${OWNER}:${PID}`)).toBe(want);
    expect(toSubgraphId(OWNER, want)).toBe(want);
  });
  it("toSubgraphId keeps the payload part byte for byte", () => {
    expect(toSubgraphId(OWNER, "MiXeD-Id")).toBe(`${LOWER}:MiXeD-Id`);
  });
  it("toSubgraphId refuses another account, empty ids and bad owners", () => {
    expect(() => toSubgraphId(OWNER, `${OTHER}:${PID}`)).toThrow(/another account/);
    expect(() => toSubgraphId(OWNER, "")).toThrow(/empty/);
    expect(() => toSubgraphId(OWNER, `${LOWER}:`)).toThrow(/empty/);
    expect(() => toSubgraphId("0x0", PID)).toThrow(/owner/);
  });
  it("toPayloadId strips only the owner's own prefix", () => {
    expect(toPayloadId(OWNER, PID)).toBe(PID);
    expect(toPayloadId(OWNER, `${LOWER}:${PID}`)).toBe(PID);
    expect(toPayloadId(OWNER, `${OWNER}:${PID}`)).toBe(PID);
    expect(toPayloadId(OWNER, `${OTHER}:${PID}`)).toBe(`${OTHER}:${PID}`);
    // stripping would change what the id resolves to: keep the own prefix
    expect(toPayloadId(OWNER, `${LOWER}:${OTHER}:x`)).toBe(`${LOWER}:${OTHER}:x`);
    expect(toPayloadId(OWNER, `${OWNER}:`)).toBe(`${LOWER}:`);
    expect(() => toPayloadId(OWNER, "")).toThrow(/empty/);
  });
  it("toWriteId = ours-check then payload id", () => {
    expect(toWriteId(OWNER, `${LOWER}:${PID}`)).toBe(PID);
    expect(toWriteId(OWNER, PID)).toBe(PID);
    expect(() => toWriteId(OWNER, `${OTHER}:${PID}`)).toThrow(/another account/);
  });
  it("lookupIds: payload id first, then the V2 id", () => {
    expect(lookupIds(OWNER, `${OWNER}:${PID}`)).toEqual([PID, `${LOWER}:${PID}`]);
    expect(lookupIds(OWNER, PID)).toEqual([PID, `${LOWER}:${PID}`]);
  });
});

describe("selectFactRow", () => {
  const v1 = { id: PID, owner: LOWER, isActive: true };
  const v2 = { id: `${LOWER}:${PID}`, owner: LOWER, isActive: true };
  it("finds a V1-shaped row and a V2-shaped row from either input form", () => {
    for (const input of [PID, `${LOWER}:${PID}`, `${OWNER}:${PID}`]) {
      expect(selectFactRow(OWNER, input, [v1])).toEqual(v1);
      expect(selectFactRow(OWNER, input, [v2])).toEqual(v2);
    }
  });
  it("returns null only for no row (never a state)", () => {
    expect(selectFactRow(OWNER, PID, [])).toBeNull();
  });
  it("skips rows of another owner or fact", () => {
    expect(selectFactRow(OWNER, PID, [{ ...v1, owner: OTHER }])).toBeNull();
    expect(selectFactRow(OWNER, PID, [{ ...v1, id: "other" }])).toBeNull();
  });
  it("bare row wins when both forms are returned", () => {
    const both = [{ ...v2, isActive: false }, v1];
    expect(selectFactRow(OWNER, PID, both)).toEqual(v1);
  });
  it("conflicting duplicates and malformed rows throw", () => {
    expect(() => selectFactRow(OWNER, PID, [v1, { ...v1, isActive: false }])).toThrow(/conflicting/);
    expect(() => selectFactRow(OWNER, PID, [{ id: PID, owner: LOWER }])).toThrow(/malformed/);
    expect(() => selectFactRow(OWNER, PID, undefined)).toThrow(/facts/);
  });
  it("an inactive row is returned as inactive, not as missing", () => {
    expect(selectFactRow(OWNER, PID, [{ ...v2, isActive: false }])?.isActive).toBe(false);
  });
});

function sf(id: string): SubgraphFact {
  return {
    id,
    encryptedBlob: "0xabcd",
    decayScore: "1",
    timestamp: "1700000000",
    createdAt: "1700000000",
    version: 4,
    isActive: true,
  } as unknown as SubgraphFact;
}

describe("browse rows carry payload ids", () => {
  it("V1 rows stay as they are, V2 rows lose the owner prefix", () => {
    const rows = subgraphFactsToRawFacts([sf(PID), sf(`${LOWER}:other`)], OWNER);
    expect(rows.map((r) => r.id)).toEqual([PID, "other"]);
  });
  it("a fact returned in both forms appears once, the bare row wins", () => {
    const a = subgraphFactsToRawFacts([sf(`${LOWER}:${PID}`), sf(PID)], OWNER);
    const b = subgraphFactsToRawFacts([sf(PID), sf(`${LOWER}:${PID}`)], OWNER);
    expect(a.map((r) => r.id)).toEqual([PID]);
    expect(b.map((r) => r.id)).toEqual([PID]);
  });
});

const KEYS: SessionKeys = {
  authKey: new Uint8Array(),
  encryptionKey: new Uint8Array(32),
  authKeyHex: "",
  eoaAddress: "0x0",
  walletAddress: OWNER,
  chainId: 100,
};

function stubSubgraph(facts: unknown[]) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () => ({ data: { facts } }),
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("fetchFactWireFields on V1 and V2 answers", () => {
  const wire = { encryptedEmbedding: "ee", blindIndexEntries: [{ hash: "h1" }] };
  it("asks one owner-scoped id_in query with both ids", async () => {
    const m = stubSubgraph([{ id: PID, owner: LOWER, isActive: true, ...wire }]);
    await fetchFactWireFields(KEYS, `${OWNER}:${PID}`);
    const body = JSON.parse(m.mock.calls[0][1]?.body as string);
    expect(body.variables).toEqual({ ids: [PID, `${LOWER}:${PID}`], owner: LOWER });
    expect(body.query).toContain("id_in");
  });
  it("reads a V1-shaped row", async () => {
    stubSubgraph([{ id: PID, owner: LOWER, isActive: true, ...wire }]);
    expect(await fetchFactWireFields(KEYS, PID)).toEqual({
      encryptedEmbedding: "ee",
      blindIndices: ["h1"],
    });
  });
  it("reads a V2-shaped row", async () => {
    stubSubgraph([{ id: `${LOWER}:${PID}`, owner: LOWER, isActive: true, ...wire }]);
    expect(await fetchFactWireFields(KEYS, PID)).toEqual({
      encryptedEmbedding: "ee",
      blindIndices: ["h1"],
    });
  });
  it("a missing row throws (never read as empty fields)", async () => {
    stubSubgraph([]);
    await expect(fetchFactWireFields(KEYS, PID)).rejects.toThrow(/not found/);
  });
  it("an inactive row throws", async () => {
    stubSubgraph([{ id: `${LOWER}:${PID}`, owner: LOWER, isActive: false, ...wire }]);
    await expect(fetchFactWireFields(KEYS, PID)).rejects.toThrow(/no longer active/);
  });
  it("a row of another account is not used", async () => {
    stubSubgraph([{ id: PID, owner: OTHER, isActive: true, ...wire }]);
    await expect(fetchFactWireFields(KEYS, PID)).rejects.toThrow(/not found/);
  });
  it("another account's id is refused before any request", async () => {
    const m = stubSubgraph([]);
    await expect(fetchFactWireFields(KEYS, `${OTHER}:${PID}`)).rejects.toThrow(/another account/);
    expect(m).not.toHaveBeenCalled();
  });
});

describe("writes refuse another account's id before any network call", () => {
  const mustNotSign = async (): Promise<string> => {
    throw new Error("sign() must not run");
  };
  it("deleteFact / batchDeleteFacts", async () => {
    const m = stubSubgraph([]);
    await expect(deleteFact(`${OTHER}:${PID}`, KEYS, mustNotSign)).rejects.toThrow(/another account/);
    await expect(
      batchDeleteFacts([PID, `${OTHER}:${PID}`], KEYS, mustNotSign),
    ).rejects.toThrow(/another account/);
    expect(m).not.toHaveBeenCalled();
  });
  it("pin of an item carrying a foreign id", async () => {
    const m = stubSubgraph([]);
    const item = {
      id: `${OTHER}:${PID}`,
      claim: { id: "c", text: "t", type: "claim", source: "user", created_at: "x", schema_version: "1.0" },
      type: "claim",
      pinned: false,
      createdAt: new Date(),
      rawBlob: "",
      blindIndices: [],
      decayScore: 1,
      isActive: true,
    } as unknown as VaultItem;
    await expect(setPinStatus(item, "pinned", KEYS, mustNotSign)).rejects.toThrow(/another account/);
    expect(m).not.toHaveBeenCalled();
  });
});
