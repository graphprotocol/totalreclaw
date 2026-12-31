/**
 * A signed-in request that the relay no longer takes ends the session here.
 * The app holds no owner key between prompts, so it never signs in by itself.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { onSessionEnded, resetSignInMemory } from "./signIn";
import { getAccount } from "../api";
import { bundlerRpc } from "../bundler";
import type { SessionKeys } from "../types";

const session: SessionKeys = {
  bearer: "tra_stg_T1",
  signIn: { receivedAt: 0, expiresIn: 86400 },
  encryptionKey: new Uint8Array(32),
  eoaAddress: "",
  walletAddress: "0x1111111111111111111111111111111111111111",
  chainId: 100,
};
const legacy: SessionKeys = { ...session, bearer: "ab".repeat(32), signIn: undefined };

const fetchMock = vi.fn<typeof fetch>();
const ended = vi.fn();
let stop: () => void;
const answer = (status: number, body: unknown) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  fetchMock.mockReset();
  ended.mockReset();
  resetSignInMemory();
  vi.stubGlobal("fetch", fetchMock);
  stop = onSessionEnded(ended);
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

const requests = [
  ["billing", (k: SessionKeys) => getAccount(k)],
  ["bundler", (k: SessionKeys) => bundlerRpc(k, "eth_chainId", [])],
] as const;

describe.each(requests)("%s request", (_name, request) => {
  it("carries the token", async () => {
    answer(200, { result: "0x64" });
    await request(session);
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: "Bearer tra_stg_T1" });
  });

  it.each([
    [{ error_code: "token_expired" }, "expired"],
    [{ error_code: "token_revoked" }, "ended"],
    [{ error_code: "token_unknown" }, "ended"],
    [{ error_code: "token_wrong_env" }, "environment"],
    [{ error: "Invalid credentials" }, "ended"],
  ])("ends the session on 401 %j", async (body, why) => {
    answer(401, body);
    await expect(request(session)).rejects.toThrow(/Unlock your vault/);
    expect(ended).toHaveBeenCalledWith("tra_stg_T1", why);
  });

  it.each([
    [403, { error_code: "sender_not_owned" }],
    [500, { error_code: "internal_error" }],
    [429, { error_code: "rate_limited", retry_after: 30 }],
    [401, { error_code: "something_else" }],
  ])("keeps the session on %i %j", async (status, body) => {
    answer(status, body);
    await expect(request(session)).rejects.toThrow();
    expect(ended).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["constructor", "__proto__", "toString"])("does not end the session for the code %s", async (code) => {
    answer(401, { error_code: code });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(request(session)).rejects.toThrow();
    expect(ended).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("leaves a 401 on the auth key as it is today", async () => {
    answer(401, { error: "Invalid credentials" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(request(legacy)).rejects.toThrow(/give this code: E[15]\./);
    expect(log.mock.calls.join()).toContain("401");
    log.mockRestore();
    expect(ended).not.toHaveBeenCalled();
  });

  it("asks for an update when the auth key is no longer taken, and says so to the vault", async () => {
    answer(401, { error_code: "legacy_auth_disabled" });
    await expect(request(legacy)).rejects.toThrow(
      "This version of TotalReclaw is too old for our service. Please update it.",
    );
    expect(ended).toHaveBeenCalledWith(legacy.bearer, "ended");
  });
});
