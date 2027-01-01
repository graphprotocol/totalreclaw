import { describe, it, expect, vi, afterEach } from "vitest";
import { fromNewPhrase, hand } from "./handover";
import { MOCK_ACCOUNT, MOCK_CS, MOCK_HOST } from "./mock-enclave.test-util";
import { ownerOfAdmission } from "./admission.test-util";
import type { VerifiedEnclave } from "./types";

vi.mock("../wasm", () => import("./core-wasm.test-util"));

afterEach(() => vi.unstubAllGlobals());

// The public BIP-39 test vector; MOCK_ACCOUNT is its account.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TARGET = { cs: MOCK_CS, host: MOCK_HOST };
// The owner address of that phrase (BIP-44, m/44'/60'/0'/0/0).
const OWNER = "0x9858effd232b4033e47d90003d41ec34ecaeda94";

/** The relay's account lookup: no test here reaches a network. */
const stubRelay = (smartAccount: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: smartAccount }))));

describe("the account of a phrase", () => {
  it("comes from the key, not from the relay's answer", async () => {
    const other = "0x1111111111111111111111111111111111111111";
    stubRelay(other);
    const handover = await fromNewPhrase(PHRASE, 100, TARGET);
    expect(handover.smartAccount).toBe(MOCK_ACCOUNT);
    const bundle = JSON.parse(new TextDecoder().decode(handover.bundle)) as { account: { smart_account: string } };
    expect(bundle.account.smart_account.toLowerCase()).toBe(MOCK_ACCOUNT);
  });

  it("carries the owner's signature for this sign-in, and not the key", async () => {
    stubRelay(MOCK_ACCOUNT);
    const { admission } = await fromNewPhrase(PHRASE, 100, TARGET);
    expect(admission.owner).toBe(OWNER);
    expect(ownerOfAdmission(admission, MOCK_HOST, MOCK_CS)).toBe(OWNER);
    // Another sign-in or another server does not take it.
    expect(ownerOfAdmission(admission, MOCK_HOST, "A".repeat(22))).not.toBe(OWNER);
    expect(ownerOfAdmission(admission, "example.com", MOCK_CS)).not.toBe(OWNER);
    expect(Object.keys(admission).sort()).toEqual(["owner", "signature", "v"]);
  });
});

describe("hand", () => {
  // The last step before keys leave: the list is checked here too, not only on the page.
  it("sends nothing for an account that is not listed, and wipes what it held", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const handover = {
      bundle: new Uint8Array(8).fill(1),
      authKey: new Uint8Array(32).fill(2),
      smartAccount: "0xAb",
      admission: { v: 1 as const, owner: OWNER, signature: "0x" },
    };
    const outcome = await hand({} as VerifiedEnclave, handover, ["0xcd"]);
    expect(outcome).toEqual({ ok: false, failure: "not-a-test-account" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(handover.bundle.every((b) => b === 0)).toBe(true);
    expect(handover.authKey.every((b) => b === 0)).toBe(true);
  });
});
