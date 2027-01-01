/** Revoking a server key: the owner signs the account's call, and the chain is read again. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  submitCall: vi.fn(),
  readAccountState: vi.fn(),
  getAccount: vi.fn(),
  signIn: vi.fn(),
  signLogin: vi.fn(() => "0xsigned"),
  endSession: vi.fn(),
}));
vi.mock("../auth/signIn", async (original) => ({
  ...(await original<typeof import("../auth/signIn")>()),
  signIn: h.signIn,
  signLogin: h.signLogin,
  endSession: h.endSession,
}));
vi.mock("../userop", () => ({ submitCall: h.submitCall }));
vi.mock("../api", () => ({ getAccount: h.getAccount, getServerUrl: () => "https://relay.example" }));
vi.mock("./accountKeys", async (original) => ({
  ...(await original<typeof import("./accountKeys")>()),
  readAccountState: h.readAccountState,
}));
const core = vi.hoisted(() => ({
  encodeRevokeSessionKey: vi.fn(() => new Uint8Array([0xb6, 0x1d])),
  signUserOp: vi.fn((hash: string, key: string) => `${hash}:${key}`),
}));
vi.mock("../wasm", () => ({ loadCore: async () => core }));

import { ServiceError } from "../pageError";
import { readServerKeys, revokeServerKey } from "./serverKeys";

const ACCOUNT = "0x1111111111111111111111111111111111111111";
const KEY = `0x${"Ab".repeat(20)}`;
// Signed in at unlock: the token is what the relay gives an owner's signature.
const KEYS = { walletAddress: ACCOUNT, bearer: "token", signIn: { receivedAt: 1, expiresIn: 60 }, chainId: 100 } as never;
// A vault opened without that sign-in carries the auth key.
const AUTH_KEY_ONLY = { walletAddress: ACCOUNT, bearer: "auth-key", chainId: 100 } as never;
const withOwnerKey = <T>(fn: (k: Uint8Array) => Promise<T>) => fn(new Uint8Array([7, 7]));
const upgraded = (...keys: string[]) => ({ kind: "upgraded", keys: keys.map((key) => ({ key, target: "", validUntil: 1 })) });

beforeEach(() => {
  h.submitCall.mockReset().mockResolvedValue({ success: true });
  h.readAccountState.mockReset().mockResolvedValue(upgraded());
  h.getAccount.mockReset().mockResolvedValue({ chain_id: 100 });
  h.endSession.mockReset();
  h.signLogin.mockClear();
  h.signIn.mockReset().mockImplementation(async ({ sign }: { sign: (c: unknown) => Promise<string> }) => {
    await sign({ nonce: "0x1" });
    return { kind: "session", token: "fresh", receivedAt: 5, expiresIn: 60 };
  });
});

describe("revokeServerKey", () => {
  it("sends the account's own revoke call, signed by the owner", async () => {
    await revokeServerKey(KEYS, withOwnerKey, KEY, 100);
    expect(core.encodeRevokeSessionKey).toHaveBeenCalledWith(ACCOUNT, KEY);
    const [call, ctx] = h.submitCall.mock.calls[0];
    expect(call).toEqual({ callData: "0xb61d" });
    expect(ctx).toMatchObject({ keys: { walletAddress: ACCOUNT, bearer: "token" }, chainId: 100 });
    // The signer signs the hash with the owner key, and only when asked.
    expect(core.signUserOp).not.toHaveBeenCalled();
    expect(await ctx.sign("ab")).toBe("ab:0707");
  });

  it("counts only what the chain says afterwards", async () => {
    // The receipt is missing, but the key is gone.
    h.submitCall.mockResolvedValue({ success: false });
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).resolves.toBeUndefined();
    // A receipt that says it worked, but the key is still listed.
    h.submitCall.mockResolvedValue({ success: true });
    h.readAccountState.mockResolvedValue(upgraded(KEY.toLowerCase()));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("not confirmed");
  });

  it.each([{ kind: "new" }, { kind: "stock" }])("an account that reads as %j confirms nothing", async (state) => {
    h.readAccountState.mockResolvedValue(state);
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("not confirmed");
  });

  it("signs nothing when the chain of the account is unknown or not this build's", async () => {
    h.getAccount.mockRejectedValue(new Error("down"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
    h.getAccount.mockResolvedValue({ chain_id: 1 });
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it("uses the sign-in of the unlock, and signs in with the owner key when there was none", async () => {
    await revokeServerKey(KEYS, withOwnerKey, KEY, 100);
    expect(h.signIn).not.toHaveBeenCalled();
    await revokeServerKey(AUTH_KEY_ONLY, withOwnerKey, KEY, 100);
    expect(h.signLogin).toHaveBeenCalledWith({ nonce: "0x1" }, new Uint8Array([7, 7]), expect.any(String));
    expect(h.submitCall.mock.calls[1][1].keys).toMatchObject({ bearer: "fresh" });
    // The sign-in made for this is ended; the one of the unlock is not.
    expect(h.endSession.mock.calls.map((c) => c[1])).toEqual(["fresh"]);
  });

  it.each([
    ["the relay has no sign-in", () => h.signIn.mockResolvedValue({ kind: "legacy" })],
    ["the sign-in fails", () => h.signIn.mockRejectedValue(new Error("no"))],
    ["the passkey step is cancelled", () => h.signIn.mockRejectedValue(new DOMException("no", "NotAllowedError"))],
  ])("sends nothing when %s, and does not say turned off", async (_name, fail) => {
    fail();
    await expect(revokeServerKey(AUTH_KEY_ONLY, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it.each([
    ["the relay asks for the owner's sign-in", "bundler pm_sponsorUserOperation: no [sponsorship_owner_sign_in_required]"],
    ["the token ran out", 'bundler eth_getUserOperationReceipt → 401: {"error_code":"token_expired"}'],
  ])("signs in once more and turns it off when %s", async (_name, detail) => {
    h.submitCall.mockRejectedValueOnce(new ServiceError("E5", detail));
    await revokeServerKey(KEYS, withOwnerKey, KEY, 100);
    expect(h.signIn).toHaveBeenCalledTimes(1);
    expect(h.submitCall.mock.calls.map((c) => c[1].keys.bearer)).toEqual(["token", "fresh"]);
    // Neither try carries the mark that locks the vault on a refused token.
    expect(h.submitCall.mock.calls.map((c) => c[1].keys.signIn)).toEqual([undefined, undefined]);
    expect(h.endSession.mock.calls.map((c) => c[1])).toEqual(["fresh"]);
  });

  it("signs in once more only, and says that it was not turned off", async () => {
    h.submitCall.mockRejectedValue(new ServiceError("E5", "bundler x: no [sponsorship_owner_sign_in_required]"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
    expect(h.submitCall).toHaveBeenCalledTimes(2);
  });

  it("does not sign in again for another failure", async () => {
    h.submitCall.mockRejectedValue(new ServiceError("E5", "bundler x: no [sponsorship_call_not_allowed]"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
    expect(h.signIn).not.toHaveBeenCalled();
    expect(h.submitCall).toHaveBeenCalledTimes(1);
  });

  it("says when the account had too many changes today", async () => {
    h.submitCall.mockRejectedValue(new ServiceError("E5", "bundler pm_sponsorUserOperation: no [session_key_daily_limit]"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Too many changes");
  });

  it("says that it was not turned off when sending fails", async () => {
    h.submitCall.mockRejectedValue(new Error("refused"));
    await expect(revokeServerKey(KEYS, withOwnerKey, KEY, 100)).rejects.toThrow("Could not turn it off");
  });
});

describe("readServerKeys", () => {
  it.each([{ kind: "new" }, { kind: "stock" }])("says for %j that the account has no key list", async (state) => {
    h.readAccountState.mockResolvedValue(state);
    expect(await readServerKeys(KEYS)).toBeNull();
  });

  it("lists the keys of an upgraded account", async () => {
    h.readAccountState.mockResolvedValue(upgraded(KEY));
    expect((await readServerKeys(KEYS))!.map((e) => e.key)).toEqual([KEY]);
  });
});
