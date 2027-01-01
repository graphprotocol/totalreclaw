import { describe, it, expect, vi, afterEach } from "vitest";
import { runAttestationCheck } from "./check";
import { verifyQuote } from "./dcap";
import { fromNewPhrase, hand } from "./handover";
import {
  buildMockEnclave,
  MOCK_ACCOUNT,
  MOCK_CS,
  MOCK_HOST,
  MOCK_PROFILE,
  stubEnclaveFetch,
} from "./mock-enclave.test-util";
import { ownerOfAdmission } from "./admission.test-util";
import type { VerifiedEnclave } from "./types";

vi.mock("../wasm", () => import("./core-wasm.test-util"));
vi.mock("./dcap", () => ({ verifyQuote: vi.fn(), fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })) }));

afterEach(() => vi.unstubAllGlobals());

// The public BIP-39 test vector; MOCK_ACCOUNT is its account.
const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
/** A server that passed the check, as the page has one before it asks for a vault. */
async function checked(opts: Parameters<typeof stubEnclaveFetch>[1] = {}) {
  const mock = buildMockEnclave();
  const server = stubEnclaveFetch(mock, opts);
  vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
  const r = await runAttestationCheck({ cs: MOCK_CS, host: MOCK_HOST }, MOCK_PROFILE, 1790000000);
  if (!r.ok) throw new Error(r.error.code);
  return { enclave: r.value, server };
}
// The owner address of that phrase (BIP-44, m/44'/60'/0'/0/0).
const OWNER = "0x9858effd232b4033e47d90003d41ec34ecaeda94";

/** The relay's account lookup: no test here reaches a network. */
const stubRelay = (smartAccount: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: smartAccount }))));

describe("the account of a phrase", () => {
  it("comes from the key, not from the relay's answer", async () => {
    const other = "0x1111111111111111111111111111111111111111";
    const { enclave } = await checked();
    stubRelay(other);
    const handover = await fromNewPhrase(PHRASE, 100, enclave);
    expect(handover.smartAccount).toBe(MOCK_ACCOUNT);
    const bundle = JSON.parse(new TextDecoder().decode(handover.bundle)) as { account: { smart_account: string } };
    expect(bundle.account.smart_account.toLowerCase()).toBe(MOCK_ACCOUNT);
  });

  it("carries the owner's signature for this sign-in, and not the key", async () => {
    const { enclave } = await checked();
    stubRelay(MOCK_ACCOUNT);
    const { admission } = await fromNewPhrase(PHRASE, 100, enclave);
    expect(admission.owner).toBe(OWNER);
    expect(ownerOfAdmission(admission, MOCK_HOST, MOCK_CS)).toBe(OWNER);
    // Another sign-in or another server does not take it.
    expect(ownerOfAdmission(admission, MOCK_HOST, "A".repeat(22))).not.toBe(OWNER);
    expect(ownerOfAdmission(admission, "example.com", MOCK_CS)).not.toBe(OWNER);
    expect(Object.keys(admission).sort()).toEqual(["owner", "signature", "v"]);
  });
});

describe("hand", () => {
  it("sends no keys when the page was left after the first call", async () => {
    const { enclave, server } = await checked();
    const handover = {
      bundle: new Uint8Array(8).fill(1),
      authKey: new Uint8Array(32).fill(2),
      smartAccount: MOCK_ACCOUNT,
      admission: { v: 1 as const, owner: OWNER, signature: "0x" },
      registered: true,
    };
    const outcome = await hand(enclave, handover, null, undefined, () => true);
    expect(outcome).toMatchObject({ ok: false, failure: "left" });
    expect(server.calls.some((c) => c.url.endsWith("/complete"))).toBe(false);
    expect(handover.bundle.every((b) => b === 0)).toBe(true);
  });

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
