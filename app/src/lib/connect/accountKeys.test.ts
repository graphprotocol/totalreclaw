/**
 * What the account says about its server keys, and the one list Settings shows
 * from the chain and the server.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readKeyValid, readAccountState, type SessionKeyCore } from "./accountKeys";
import { assistantRows, type Connection, type SessionKeyEntry } from "./connections";

const KEYS = { walletAddress: "0x1111111111111111111111111111111111111111", bearer: "ab".repeat(32) } as never;

// Stands in for core's two calls; the answer bytes are the entries as JSON.
const core: SessionKeyCore = {
  encodeGetSessionKeys: () => new Uint8Array([0xaa, 0xbb]),
  decodeSessionKeys: (answer) => {
    if (answer.length === 0) throw new Error("not a session key list");
    return new TextDecoder().decode(answer);
  },
};
const answer = (entries: SessionKeyEntry[]) => `0x${Buffer.from(JSON.stringify(entries)).toString("hex")}`;

type Reply = { result?: unknown; error?: { message: string } };
const calls: { method: string; params: unknown[] }[] = [];
function relay(replies: Record<string, Reply>, status = 200) {
  calls.length = 0;
  vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body);
    calls.push(req);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...replies[req.method] }), { status });
  });
}
afterEach(() => vi.unstubAllGlobals());

const entry = (n: number, validUntil = 2_000_000_000): SessionKeyEntry => ({
  key: `0x${String(n).repeat(40)}`,
  target: "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6",
  validUntil,
});

describe("readAccountState", () => {
  it("an address without code is a new account, and nothing else is asked", async () => {
    relay({ eth_getCode: { result: "0x" } });
    expect(await readAccountState(core, KEYS)).toEqual({ kind: "new" });
    expect(calls.map((c) => c.method)).toEqual(["eth_getCode"]);
  });

  it("an upgraded account names its keys", async () => {
    relay({ eth_getCode: { result: "0x60" }, eth_call: { result: answer([entry(2)]) } });
    expect(await readAccountState(core, KEYS)).toEqual({ kind: "upgraded", keys: [entry(2)] });
    expect(calls[1].params[0]).toEqual({ to: "0x1111111111111111111111111111111111111111", data: "0xaabb" });
  });

  it("a reverted call is an account that is not upgraded", async () => {
    relay({ eth_getCode: { result: "0x60" }, eth_call: { error: { message: "execution reverted" } } });
    expect(await readAccountState(core, KEYS)).toEqual({ kind: "stock" });
  });

  it.each([
    ["another error", { eth_getCode: { result: "0x60" }, eth_call: { error: { message: "rate limited" } } }],
    ["words that also mean out of gas", { eth_getCode: { result: "0x60" }, eth_call: { error: { message: "VM execution error." } } }],
    ["an empty answer", { eth_getCode: { result: "0x60" }, eth_call: { result: "0x" } }],
    ["no code answer", { eth_getCode: { result: null } }],
  ])("guesses nothing from %s", async (_name, replies) => {
    relay(replies);
    await expect(readAccountState(core, KEYS)).rejects.toThrow();
  });

  it("guesses nothing when the relay refuses", async () => {
    relay({ eth_getCode: { result: "0x60" } }, 403);
    await expect(readAccountState(core, KEYS)).rejects.toThrow();
  });
});

describe("assistantRows", () => {
    const connection = (id: string, key?: string): Connection => ({
    id,
    assistant: "Grok",
    connectedAt: 1_700_000_000,
    lastUsedAt: null,
    ...(key ? { key } : {}),
  });

  it("names the keys of the chain with what the server says, matched by key", () => {
    const upper = `0x${"a".repeat(40)}`;
    const rows = assistantRows(
      [{ ...entry(1), key: upper.toUpperCase().replace("0X", "0x") }],
      [connection("one", upper)],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "one", assistant: "Grok", validUntil: 2_000_000_000 });
    expect(rows[0].key?.toLowerCase()).toBe(upper);
  });

  it("shows a key the server does not name, and a connection the chain does not list", () => {
    const rows = assistantRows([entry(2)], [connection("owner-key"), connection("gone", entry(3).key)]);
    expect(rows.map((r) => [r.id, r.key, r.assistant])).toEqual([
      ["owner-key", null, "Grok"],
      ["gone", null, "Grok"],
      [null, entry(2).key, null],
    ]);
  });

  it("shows a key whose end date has passed too: the device's clock decides nothing", () => {
    const ended = entry(4, 1_000);
    expect(assistantRows([ended], []).map((r) => [r.id, r.key, r.validUntil])).toEqual([[null, ended.key, 1_000]]);
    expect(assistantRows([ended], [connection("old", ended.key)]).map((r) => [r.id, r.key])).toEqual([["old", ended.key]]);
  });

  it("without the server, the chain alone is the list", () => {
    expect(assistantRows([entry(2)], null)).toEqual([
      { id: null, key: entry(2).key, assistant: null, connectedAt: null, lastUsedAt: null, validUntil: 2_000_000_000 },
    ]);
  });
});

describe("readKeyValid", () => {
  const check = vi.fn((..._: unknown[]) => true);
  const keyCore = { encodeGetSessionKey: (k: string) => new Uint8Array([k.length]), sessionKeyIsValid: check };

  it("asks the account about the key and lets core judge the answer", async () => {
    relay({ eth_call: { result: "0x0102" } });
    expect(await readKeyValid(keyCore, KEYS, "0xab", "0xcontract", 1_800_000_000)).toBe(true);
    expect(calls[0].params[0]).toEqual({ to: "0x1111111111111111111111111111111111111111", data: "0x04" });
    expect(check).toHaveBeenCalledWith(new Uint8Array([1, 2]), "0xcontract", 1_800_000_000n);
  });

  it("is no for an account without a key list", async () => {
    relay({ eth_call: { error: { message: "execution reverted" } } });
    expect(await readKeyValid(keyCore, KEYS, "0xab", "0xcontract", 1)).toBe(false);
  });

  it("guesses nothing from another error", async () => {
    relay({ eth_call: { error: { message: "rate limited" } } });
    await expect(readKeyValid(keyCore, KEYS, "0xab", "0xcontract", 1)).rejects.toThrow();
  });
});
