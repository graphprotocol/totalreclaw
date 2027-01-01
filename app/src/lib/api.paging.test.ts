/** A vault of any size is read whole, and a page that cannot be read is an error. */
import { afterEach, describe, it, expect, vi } from "vitest";
import { exportAllFacts } from "./api";
import type { SessionKeys } from "./types";

const KEYS = { walletAddress: "0x" + "11".repeat(20), bearer: "ab" } as SessionKeys;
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
function serve(total: number, fail?: () => Response, cap = 1000) {
  const all = Array.from({ length: total }, (_, i) => row(i));
  const fn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: { first: number; after?: string; skip?: number } };
    if (/orderBy: timestamp/.test(query)) {
      return new Response(JSON.stringify({ data: { facts: [...all].reverse().slice(0, Math.min(variables.first, cap)) } }));
    }
    if ((variables.skip ?? 0) > 5000) return new Response(JSON.stringify({ errors: [{ message: "skip too large" }] }));
    if (fail && variables.after) return fail();
    const from = all.filter((r) => r.id > (variables.after ?? ""));
    return new Response(JSON.stringify({ data: { facts: from.slice(0, Math.min(variables.first, cap)) } }));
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

  it("does not take a short page for the last one", async () => {
    serve(250, undefined, 100);
    expect(await exportAllFacts(KEYS)).toHaveLength(250);
  });

  it("is an error when the pages do not advance", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { facts: [row(1)] } }))));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(exportAllFacts(KEYS)).rejects.toThrow(/code: E2/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("did not advance"));
    log.mockRestore();
  });

  /** A walk of two pages, then the newest rows as given. */
  function serveChanging(newest: unknown[]) {
    serve(1500);
    const walk = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
      /orderBy: timestamp/.test(String(init.body)) ? new Response(JSON.stringify({ data: { facts: newest } })) : walk(url, init)));
  }
  const justNow = (i: number) => ({ ...row(i), id: `a-new-${String(i).padStart(5, "0")}`, timestamp: String(Math.floor(Date.now() / 1000)) });

  it("adds a row replaced between two pages", async () => {
    serveChanging([justNow(1), row(1499)]);
    const onChanged = vi.fn();
    const facts = await exportAllFacts(KEYS, undefined, { onChanged });
    expect(facts).toHaveLength(1501);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("says that the vault changed when the newest rows are all new", async () => {
    serveChanging(Array.from({ length: 1000 }, (_, i) => justNow(i)));
    const onChanged = vi.fn();
    await exportAllFacts(KEYS, undefined, { onChanged });
    expect(onChanged).toHaveBeenCalled();
  });

  it("says it also when this computer's clock is ahead", async () => {
    serveChanging(Array.from({ length: 1000 }, (_, i) => justNow(i)));
    const later = Date.now() + 3_600_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const onChanged = vi.fn();
    await exportAllFacts(KEYS, undefined, { onChanged });
    expect(onChanged).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("takes the block time when the row's own date is zero", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: RequestInit) => {
      const first = !JSON.parse(String(init.body)).variables.after;
      return new Response(JSON.stringify({ data: { facts: first ? [{ ...row(1), createdAt: "0", timestamp: "1700000000" }] : [] } }));
    }));
    expect((await exportAllFacts(KEYS))[0].created_at).toBe("2023-11-14T22:13:20.000Z");
  });

  it("asks a page that is too large again with fewer rows", async () => {
    serve(250);
    const answered = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) =>
      JSON.parse(String(init.body)).variables.first > 100 ? new Response("", { status: 504 }) : answered(url, init)));
    expect(await exportAllFacts(KEYS)).toHaveLength(250);
  });

  it.each([
    ["sign-in refused", 401, ""],
    ["not allowed", 403, ""],
    ["a rate limit without words", 429, ""],
    ["a rate limit", 429, JSON.stringify({ error: "rate_limited" })],
    ["an app that is too old", 426, JSON.stringify({ error_code: "client_unsupported" })],
  ])("does not ask again with fewer rows after %s", async (_, status, body) => {
    const fn = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal("fetch", fn);
    await expect(exportAllFacts(KEYS)).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("reads a vault that holds a row with a date no calendar has", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: RequestInit) => {
      const first = !JSON.parse(String(init.body)).variables.after;
      return new Response(JSON.stringify({ data: { facts: first ? [{ ...row(1), createdAt: "9999999999999999" }] : [] } }));
    }));
    expect(await exportAllFacts(KEYS)).toHaveLength(1);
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
