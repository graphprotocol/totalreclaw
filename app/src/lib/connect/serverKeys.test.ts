/** Revoking a server key: the owner signs the account's call, and the chain is read again. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  submitCall: vi.fn(),
  readAccountState: vi.fn(),
  getAccount: vi.fn(),
}));
vi.mock("../userop", () => ({ submitCall: h.submitCall }));
vi.mock("../api", () => ({ getAccount: h.getAccount }));
vi.mock("./accountKeys", () => ({ readAccountState: h.readAccountState }));
const core = vi.hoisted(() => ({
  encodeRevokeSessionKey: vi.fn(() => new Uint8Array([0xb6, 0x1d])),
  signUserOp: vi.fn((hash: string, key: string) => `${hash}:${key}`),
}));
vi.mock("../wasm", () => ({ loadCore: async () => core }));

import { readServerKeys, revokeServerKey } from "./serverKeys";

const ACCOUNT = "0x1111111111111111111111111111111111111111";
const KEY = `0x${"Ab".repeat(20)}`;
const KEYS = { walletAddress: ACCOUNT, bearer: "b", chainId: 100 } as never;
const withOwnerKey = <T>(fn: (k: Uint8Array) => Promise<T>) => fn(new Uint8Array([7, 7]));
const upgraded = (...keys: string[]) => ({ kind: "upgraded", keys: keys.map((key) => ({ key, target: "", validUntil: 1 })) });

beforeEach(() => {
  h.submitCall.mockReset().mockResolvedValue({ success: true });
  h.readAccountState.mockReset().mockResolvedValue(upgraded());
  h.getAccount.mockReset().mockResolvedValue({ chain_id: 100 });
});

describe("revokeServerKey", () => {
  it("sends the account's own revoke call, signed by the owner", async () => {
    await revokeServerKey(KEYS, withOwnerKey, KEY);
    expect(core.encodeRevokeSessionKey).toHaveBeenCalledWith(ACCOUNT, KEY);
    const [call, ctx] = h.submitCall.mock.calls[0];
    expect(call).toEqual({ callData: "0xb61d" });
    expect(ctx).toMatchObject({ keys: KEYS, chainId: 100 });
    // The signer signs the hash with the owner key, and only when asked.
    expect(core.signUserOp).not.toHaveBeenCalled();
    expect(await ctx.sign("ab")).toBe("ab:0707");
  });

  it("counts only what the chain says afterwards", async () => {
    // The receipt is missing, but the key is gone.
    h.submitCall.mockResolvedValue({ success: false });
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY)).resolves.toBeUndefined();
    // A receipt that says it worked, but the key is still listed.
    h.submitCall.mockResolvedValue({ success: true });
    h.readAccountState.mockResolvedValue(upgraded(KEY.toLowerCase()));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY)).rejects.toThrow("not confirmed");
  });

  it.each([{ kind: "new" }, { kind: "stock" }])("an account that reads as %j confirms nothing", async (state) => {
    h.readAccountState.mockResolvedValue(state);
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY)).rejects.toThrow("not confirmed");
  });

  it("signs nothing when the chain of the account is unknown", async () => {
    h.getAccount.mockRejectedValue(new Error("down"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY)).rejects.toThrow("down");
    expect(h.submitCall).not.toHaveBeenCalled();
  });
});

describe("readServerKeys", () => {
  it("lists the keys of an upgraded account, and none for the others", async () => {
    h.readAccountState.mockResolvedValue(upgraded(KEY));
    expect((await readServerKeys(KEYS)).map((e) => e.key)).toEqual([KEY]);
    h.readAccountState.mockResolvedValue({ kind: "stock" });
    expect(await readServerKeys(KEYS)).toEqual([]);
  });
});
