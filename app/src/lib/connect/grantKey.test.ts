/**
 * The step before the keys go to a server with a key of its own: the owner adds
 * that key to the account on the chain. Nothing here reaches a network.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  submitCall: vi.fn(),
  readAccountState: vi.fn(),
  readKeyValid: vi.fn(),
  getAccount: vi.fn(),
  signIn: vi.fn(),
  signLogin: vi.fn(() => "0xsigned"),
  endSession: vi.fn(),
}));
const core = vi.hoisted(() => ({
  encodeAddSessionKey: vi.fn((..._: unknown[]) => new Uint8Array([0xad])),
  encodeUpgradeAndAddSessionKey: vi.fn((..._: unknown[]) => new Uint8Array([0xab])),
  encodeCreateAccount: vi.fn((..._: unknown[]) => new Uint8Array([0xcc])),
  signUserOp: vi.fn((..._: unknown[]) => "sig"),
}));
vi.mock("../userop", () => ({ submitCall: h.submitCall }));
vi.mock("../api", () => ({ getAccount: h.getAccount, getServerUrl: () => "https://relay.example" }));
vi.mock("./accountKeys", async (original) => ({
  ...(await original<typeof import("./accountKeys")>()),
  readAccountState: h.readAccountState,
  readKeyValid: h.readKeyValid,
}));
vi.mock("../wasm", () => ({ loadCore: async () => core }));
vi.mock("../auth/signIn", async (original) => ({
  ...(await original<typeof import("../auth/signIn")>()),
  signIn: h.signIn,
  signLogin: h.signLogin,
  endSession: h.endSession,
}));

import { ServiceError } from "../pageError";
import { addServerKey, SIMPLE_ACCOUNT_FACTORY, type Grant } from "./grantKey";

const ACCOUNT = "0x1111111111111111111111111111111111111111";
const KEY = `0x${"5a".repeat(20)}`;
const IMPLEMENTATION = `0x${"12".repeat(20)}`;
const DATA = `0x${"34".repeat(20)}`;
const NOW = 1_800_000_000;
const OWNER_KEY = new Uint8Array(32).fill(1);
const OWNER = "0x1a642f0e3c3af545e7acbd38b07251b3990914f1";
const entry = (n: number, validUntil = NOW + 100) => ({
  key: `0x${String(n).repeat(40)}`,
  target: DATA,
  validUntil,
});

const grant = (over: Partial<Grant> = {}): Grant => ({
  sessionKey: KEY,
  ownerKey: OWNER_KEY,
  smartAccount: ACCOUNT,
  chainId: 100,
  dataContract: DATA,
  implementation: IMPLEMENTATION,
  consented: "upgrade",
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW * 1000 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const mock of [...Object.values(h), ...Object.values(core)]) mock.mockClear();
  h.getAccount.mockReset().mockResolvedValue({ chain_id: 100 });
  h.submitCall.mockReset().mockResolvedValue({ success: true });
  h.readAccountState.mockReset().mockResolvedValue({ kind: "upgraded", keys: [] });
  h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockResolvedValue(true);
  h.signIn.mockReset().mockImplementation(async ({ sign }: { sign: (c: unknown) => Promise<string> }) => {
    await sign({ nonce: "0x1" });
    return { kind: "session", token: "token", receivedAt: 5, expiresIn: 60 };
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Runs with the fake clock, which the waits for the chain use. */
async function run(args: Grant) {
  const result = addServerKey(args);
  await vi.runAllTimersAsync();
  return result;
}

describe("addServerKey", () => {
  it("adds the key to an upgraded account, for our data contract and 90 days", async () => {
    expect(await run(grant())).toBe("on-chain");
    expect(core.encodeAddSessionKey).toHaveBeenCalledWith(ACCOUNT, KEY, DATA, BigInt(NOW + 90 * 86400));
    expect(h.submitCall).toHaveBeenCalledWith({ callData: "0xad" }, expect.objectContaining({ chainId: 100 }));
    expect(h.submitCall.mock.calls[0][1].keys).toMatchObject({ bearer: "token", walletAddress: ACCOUNT });
    expect(h.endSession).toHaveBeenCalledWith("https://relay.example", "token");
  });

  it("does nothing on the chain when the account already takes the key", async () => {
    h.readKeyValid.mockReset().mockResolvedValue(true);
    expect(await run(grant({ consented: undefined }))).toBe("on-chain");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it.each(["stock", "new"])("asks before it upgrades a %s account", async (kind) => {
    h.readAccountState.mockResolvedValue({ kind });
    expect(await run(grant({ consented: undefined }))).toBe("needs-consent");
    expect(h.submitCall).not.toHaveBeenCalled();
    expect(h.readKeyValid).not.toHaveBeenCalled();
  });

  it("asks before it adds a key to an account that is upgraded already", async () => {
    expect(await run(grant({ consented: undefined }))).toBe("needs-key-consent");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it.each(["stock", "new"])("does not take an agreement to a key for one to upgrade a %s account", async (kind) => {
    h.readAccountState.mockResolvedValue({ kind });
    expect(await run(grant({ consented: "key" }))).toBe("needs-consent");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it("adds a key to an upgraded account after an agreement to a key only", async () => {
    expect(await run(grant({ consented: "key" }))).toBe("on-chain");
    expect(h.submitCall).toHaveBeenCalledTimes(1);
  });

  it("signs nothing when the page is left before the signature", async () => {
    let gone = false;
    h.submitCall.mockImplementation(async (_call: unknown, { sign }: { sign: (hash: string) => Promise<string> }) => {
      gone = true;
      await sign("0xhash");
      return { success: true };
    });
    h.readKeyValid.mockReset().mockResolvedValue(false);
    expect(await run(grant({ left: () => gone }))).toBe("not-added");
    expect(core.signUserOp).not.toHaveBeenCalled();
  });

  it("does not wait long for a chain that takes long to answer", async () => {
    const slow = () => new Promise<boolean>((resolve) => setTimeout(resolve, 30_000, false));
    h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockImplementation(slow);
    expect(await run(grant())).toBe("not-added");
    expect(h.readKeyValid.mock.calls.length).toBeLessThan(6);
  });

  it("upgrades a stock account and adds the key in one operation", async () => {
    h.readAccountState.mockResolvedValue({ kind: "stock" });
    h.readKeyValid.mockReset().mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
    expect(core.encodeUpgradeAndAddSessionKey).toHaveBeenCalledWith(
      ACCOUNT,
      IMPLEMENTATION,
      KEY,
      DATA,
      BigInt(NOW + 90 * 86400),
    );
    expect(h.submitCall.mock.calls[0][0]).toEqual({ callData: "0xab" });
  });

  it("creates a new account in that same operation", async () => {
    h.readAccountState.mockResolvedValue({ kind: "new" });
    h.readKeyValid.mockReset().mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
    expect(core.encodeCreateAccount).toHaveBeenCalledWith(OWNER);
    expect(h.submitCall.mock.calls[0][0]).toEqual({
      callData: "0xab",
      factory: SIMPLE_ACCOUNT_FACTORY,
      factoryData: "0xcc",
    });
  });

  it("signs the operation with the owner key, and the login too", async () => {
    await run(grant());
    expect(h.signLogin).toHaveBeenCalledWith({ nonce: "0x1" }, OWNER_KEY, "https://relay.example");
    expect(await h.submitCall.mock.calls[0][1].sign("0xhash")).toBe("sig");
    expect(core.signUserOp).toHaveBeenCalledWith("0xhash", "01".repeat(32));
  });

  it("says that the list is full, and sends nothing, with 8 keys that still work", async () => {
    h.readAccountState.mockResolvedValue({ kind: "upgraded", keys: [1, 2, 3, 4, 5, 6, 7, 8].map((n) => entry(n)) });
    h.readKeyValid.mockReset().mockResolvedValue(false);
    expect(await run(grant())).toBe("list-full");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it("does not count ended keys, which the next add takes away", async () => {
    const keys = [1, 2, 3, 4, 5, 6, 7].map((n) => entry(n)).concat(entry(8, NOW - 1));
    h.readAccountState.mockResolvedValue({ kind: "upgraded", keys });
    expect(await run(grant())).toBe("on-chain");
    expect(h.submitCall).toHaveBeenCalledTimes(1);
  });

  it("waits until the chain shows the key, and gives up after a while", async () => {
    h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
    h.readKeyValid.mockReset().mockResolvedValue(false);
    expect(await run(grant())).toBe("not-added");
  });

  it("is not stopped by one read that fails while it waits", async () => {
    h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("busy")).mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
  });

  it.each([
    ["the relay has no sign-in", () => h.signIn.mockResolvedValue({ kind: "legacy" })],
    ["the sign-in fails", () => h.signIn.mockRejectedValue(new Error("no"))],
    ["the relay names another chain", () => h.getAccount.mockResolvedValue({ chain_id: 1 })],
    ["the account cannot be read", () => h.readAccountState.mockRejectedValue(new Error("down"))],
  ])("sends nothing when %s", async (_name, fail) => {
    fail();
    expect(await run(grant())).toBe("not-added");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it("sends nothing when the page was left", async () => {
    expect(await run(grant({ left: () => true }))).toBe("not-added");
    expect(h.submitCall).not.toHaveBeenCalled();
  });

  it.each([
    ["session_key_daily_limit", "daily-limit"],
    ["sponsorship_call_not_allowed", "not-added"],
  ])("reads the refusal %s as %s", async (reason, result) => {
    h.readKeyValid.mockReset().mockResolvedValue(false);
    h.submitCall.mockRejectedValue(new ServiceError("E5", `bundler pm_sponsorUserOperation: refused [${reason}]`));
    expect(await run(grant())).toBe(result);
  });

  const REFUSALS = [
    new ServiceError("E5", "bundler pm_sponsorUserOperation: no [sponsorship_owner_sign_in_required]"),
    new ServiceError("E5", 'bundler eth_sendUserOperation → 401: {"error_code":"token_expired"}'),
    new ServiceError("E1", 'API /v1/billing/status → 401: {"error_code":"token_revoked"}'),
  ];

  it.each(REFUSALS.map((e) => [e.detail, e]))("signs in once more and goes on after %s", async (_name, refusal) => {
    h.submitCall.mockRejectedValueOnce(refusal);
    h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
    expect(h.signIn).toHaveBeenCalledTimes(2);
    expect(h.submitCall).toHaveBeenCalledTimes(2);
    expect(h.endSession).toHaveBeenCalledTimes(2);
  });

  it("signs in once more only", async () => {
    h.submitCall.mockRejectedValue(REFUSALS[0]);
    h.readKeyValid.mockReset().mockResolvedValue(false);
    expect(await run(grant())).toBe("not-added");
    expect(h.signIn).toHaveBeenCalledTimes(2);
    expect(h.submitCall).toHaveBeenCalledTimes(2);
  });

  it("keeps a refused token from locking a vault that is open: the request carries no sign-in mark", async () => {
    await run(grant());
    expect(h.submitCall.mock.calls[0][1].keys.signIn).toBeUndefined();
  });

  it("finds the key on the chain when only the answer to the send was lost", async () => {
    h.submitCall.mockRejectedValue(new Error("no answer"));
    h.readKeyValid.mockReset().mockResolvedValueOnce(false).mockResolvedValue(true);
    expect(await run(grant())).toBe("on-chain");
  });
});
