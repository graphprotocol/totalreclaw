import { describe, it, expect, vi, afterEach } from "vitest";
import { hand } from "./handover";
import type { VerifiedEnclave } from "./types";

afterEach(() => vi.unstubAllGlobals());

describe("hand", () => {
  // The last step before keys leave: the list is checked here too, not only on the page.
  it("sends nothing for an account that is not listed, and wipes what it held", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handover = { bundle: new Uint8Array(8).fill(1), authKey: new Uint8Array(32).fill(2), smartAccount: "0xAb" };
    const outcome = await hand({} as VerifiedEnclave, handover, ["0xcd"]);
    expect(outcome).toEqual({ ok: false, failure: "not-a-test-account" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handover.bundle.every((b) => b === 0)).toBe(true);
    expect(handover.authKey.every((b) => b === 0)).toBe(true);
  });
});
