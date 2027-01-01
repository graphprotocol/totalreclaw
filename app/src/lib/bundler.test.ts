/**
 * A relay that takes a request and never answers must not leave the page
 * waiting for ever.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { bundlerRpc } from "./bundler";
import { getAccount } from "./api";
import type { SessionKeys } from "./types";

const keys = { bearer: "token", walletAddress: "0x1111111111111111111111111111111111111111" } as SessionKeys;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a request to the relay ends by itself", () => {
  it.each([
    ["the bundler", () => bundlerRpc(keys, "eth_getCode", [])],
    ["the account's plan", () => getAccount(keys)],
  ])("for %s, after 30 seconds", async (_name, call) => {
    const limit = AbortSignal.abort(new DOMException("timed out", "TimeoutError"));
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit);
    vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) =>
      init?.signal?.aborted ? Promise.reject(init.signal.reason) : new Promise(() => {}),
    );
    await expect(call()).rejects.toThrow("timed out");
    expect(timeout).toHaveBeenCalledWith(30_000);
  });
});
