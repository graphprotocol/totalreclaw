/** A vault of any size is read whole, and a page that cannot be read is an error. */
import { afterEach, describe, it, expect, vi } from "vitest";
import { exportAllFacts } from "./api";
import type { SessionKeys } from "./types";

const KEYS = { walletAddress: "0x" + "11".repeat(20), authKeyHex: "ab" } as SessionKeys;
const row = (i: number) => ({
  id: `id-${String(i).padStart(5, "0")}`,
  encryptedBlob: "0xab",
  decayScore: "100",
  timestamp: String(1_700_000_000 + i),
  createdAt: String(1_700_000_000 + i),
  version: 4,
  isActive: true,
});

/** Answers as the subgraph does: rows after the cursor, and no skip over 5000. */
function serve(total: number, fail?: () => Response) {
  const all = Array.from({ length: total }, (_, i) => row(i));
  const fn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { variables } = JSON.parse(String(init?.body)) as { variables: { first: number; after?: string; skip?: number } };
    if ((variables.skip ?? 0) > 5000) return new Response(JSON.stringify({ errors: [{ message: "skip too large" }] }));
    if (fail && variables.after) return fail();
    const from = all.filter((r) => r.id > (variables.after ?? ""));
    return new Response(JSON.stringify({ data: { facts: from.slice(0, variables.first) } }));
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("exportAllFacts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads more than 6,000 rows, newest first", async () => {
    serve(7001);
    const facts = await exportAllFacts(KEYS);
    expect(facts).toHaveLength(7001);
    expect(new Set(facts.map((f) => f.id)).size).toBe(7001);
    expect(facts[0].id).toBe("id-07000");
  });

  it.each([
    ["an HTTP error", () => new Response("", { status: 500 })],
    ["a query error", () => new Response(JSON.stringify({ errors: [{ message: "x" }] }))],
    ["no facts in the answer", () => new Response(JSON.stringify({ data: {} }))],
  ])("is an error when the second page is %s", async (_, fail) => {
    serve(1500, fail);
    await expect(exportAllFacts(KEYS)).rejects.toThrow();
  });
});
