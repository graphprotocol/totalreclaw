import { describe, it, expect, vi, afterEach } from "vitest";
import { fromNewPhrase, hand } from "./handover";
import { MOCK_ACCOUNT } from "./mock-enclave.test-util";
import type { VerifiedEnclave } from "./types";

vi.mock("../wasm", () => import("./core-wasm.test-util"));

afterEach(() => vi.unstubAllGlobals());

// The public BIP-39 test vector; MOCK_ACCOUNT is its account.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

describe("the account of a phrase", () => {
  it("comes from the key, not from the relay's answer", async () => {
    const other = "0x1111111111111111111111111111111111111111";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: other }))));
    const handover = await fromNewPhrase(PHRASE, 100);
    expect(handover.smartAccount).toBe(MOCK_ACCOUNT);
    const bundle = JSON.parse(new TextDecoder().decode(handover.bundle)) as { account: { smart_account: string } };
    expect(bundle.account.smart_account.toLowerCase()).toBe(MOCK_ACCOUNT);
  });
});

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
