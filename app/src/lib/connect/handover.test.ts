import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { runAttestationCheck } from "./check";
import { verifyQuote } from "./dcap";
import { drop, fromNewPhrase, fromPhrase, hand, type Handover } from "./handover";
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
const addServerKey = vi.hoisted(() => vi.fn());
vi.mock("./grantKey", () => ({ addServerKey }));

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

describe("a server with a key of its own", () => {
  const SESSION_KEY = `0x${"5a".repeat(20)}`;
  const CHAIN = { chainId: 100, dataContract: `0x${"34".repeat(20)}`, implementation: `0x${"12".repeat(20)}` };
  const refused = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
  const NOT_YET = () => refused(409, "key_not_on_chain");

  async function keyed(opts: Parameters<typeof stubEnclaveFetch>[1] = {}) {
    const mock = buildMockEnclave({ sessionKey: SESSION_KEY });
    const server = stubEnclaveFetch(mock, opts);
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const profile = { ...MOCK_PROFILE, accountImplementation: CHAIN.implementation };
    const r = await runAttestationCheck({ cs: MOCK_CS, host: MOCK_HOST }, profile, 1790000000);
    if (!r.ok) throw new Error(r.error.code);
    return { enclave: r.value, server };
  }

  const held = (): Handover => ({
    bundle: new Uint8Array(new TextEncoder().encode("{}")),
    authKey: new Uint8Array(32).fill(2),
    smartAccount: MOCK_ACCOUNT,
    admission: { v: 1, owner: OWNER, signature: "0x" },
    ownerKey: new Uint8Array(32).fill(3),
    registered: true,
  });
  const urls = (server: { calls: { url: string }[] }) => server.calls.map((c) => c.url.split("/").pop());
  const send = (enclave: VerifiedEnclave, handover: Handover, left = () => false) =>
    hand(enclave, handover, null, undefined, left, CHAIN);

  beforeEach(() => {
    addServerKey.mockReset().mockResolvedValue("on-chain");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is given vault keys with no key that signs; the owner key stays in the page", async () => {
    const { enclave } = await keyed();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes("/v1/auth/challenge")
        ? { domain: "api.totalreclaw.xyz", chain_id: 100, nonce: "0xab", expiry: 4102444800 }
        : { smart_account: MOCK_ACCOUNT, access_token: "t", data: { facts: [] } };
      return new Response(JSON.stringify(body));
    }));
    for (const handover of [await fromNewPhrase(PHRASE, 100, enclave), await fromPhrase(PHRASE, 100, enclave)]) {
      const envelope = JSON.parse(new TextDecoder().decode(handover.bundle));
      expect(Object.keys(envelope).sort()).toEqual(["owner_signature", "v", "vault_keys"]);
      const sent = JSON.parse(envelope.vault_keys);
      expect(sent.schema).toBe("vault-keys-v1");
      expect(sent.signing).toBeUndefined();
      expect(handover.ownerKey).toHaveLength(32);
      expect(new TextDecoder().decode(handover.bundle)).not.toContain(Buffer.from(handover.ownerKey!).toString("hex"));
      drop(handover);
      expect(handover.ownerKey!.every((b) => b === 0)).toBe(true);
    }
  });

  it("adds the server's key before it sends anything secret", async () => {
    const { enclave, server } = await keyed();
    const order: unknown[] = [];
    addServerKey.mockImplementation(async (grant: Record<string, unknown>) => {
      order.push(...urls(server), "grant");
      expect(grant).toMatchObject({ sessionKey: SESSION_KEY, smartAccount: MOCK_ACCOUNT, consented: undefined, ...CHAIN });
      return "on-chain";
    });
    const handover = held();
    expect(await send(enclave, handover)).toMatchObject({ ok: true });
    expect(order).toEqual(["attestation", "invitation", "grant"]);
    expect(urls(server).slice(2)).toEqual(["complete"]);
    expect(handover.ownerKey!.every((b) => b === 0)).toBe(true);
  });

  it("waits for the agreement to upgrade, and does not ask to be let in again", async () => {
    const { enclave, server } = await keyed();
    addServerKey.mockResolvedValueOnce("needs-consent");
    const handover = held();
    expect(await send(enclave, handover)).toEqual({ ok: false, failure: "needs-consent", waits: true });
    expect(urls(server)).toEqual(["attestation", "invitation"]);
    expect(handover.ownerKey!.some((b) => b !== 0)).toBe(true);
    handover.consented = "upgrade";
    expect(await send(enclave, handover)).toMatchObject({ ok: true });
    expect(addServerKey.mock.calls[1][0].consented).toBe("upgrade");
    expect(urls(server)).toEqual(["attestation", "invitation", "complete"]);
  });

  it.each([
    ["not-added", true],
    ["list-full", false],
    ["daily-limit", false],
  ])("sends no keys when the key is %s", async (result, waits) => {
    const { enclave, server } = await keyed();
    addServerKey.mockResolvedValue(result);
    const handover = held();
    expect(await send(enclave, handover)).toEqual({ ok: false, failure: result, waits });
    expect(urls(server)).not.toContain("complete");
    expect(handover.ownerKey!.every((b) => b === 0)).toBe(!waits);
  });

  it("sends the keys again while the server does not see its key yet", async () => {
    const { enclave, server } = await keyed({ completes: [NOT_YET(), refused(503, "chain_unreachable")] });
    vi.useFakeTimers();
    const outcome = send(enclave, held());
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ ok: true });
    expect(server.received).toEqual(["{}", "{}", "{}"]);
  });

  it("sends the keys again while the server is busy, and says so when it stays busy", async () => {
    const BUSY = () => refused(503, "busy");
    const { enclave, server } = await keyed({ completes: [BUSY()] });
    vi.useFakeTimers();
    const once = send(enclave, held());
    await vi.runAllTimersAsync();
    expect(await once).toMatchObject({ ok: true });
    expect(server.received).toHaveLength(2);

    const always = await keyed({ completes: Array.from({ length: 50 }, BUSY) });
    const outcome = send(always.enclave, held());
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ ok: false, failure: "busy", waits: true });
  });

  it.each([429, 502, 503, 504])("sends the same keys again after a %d from in front of the server", async (status) => {
    const { enclave, server } = await keyed({ completes: [new Response("", { status })] });
    vi.useFakeTimers();
    const outcome = send(enclave, held());
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ ok: true });
    expect(server.received).toEqual(["{}", "{}"]);
    expect(addServerKey).toHaveBeenCalledTimes(1);
  });

  it.each([502, 504])("says that a %d may have left the keys with the server", async (status) => {
    const { enclave } = await keyed({ completes: [new Response("", { status }), refused(409, "session_done")] });
    vi.useFakeTimers();
    const outcome = send(enclave, held());
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ ok: false, failure: "already", unanswered: true });
  });

  it("keeps what it holds when the keys get no answer", async () => {
    const { enclave } = await keyed();
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/complete") ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init),
    );
    const handover = held();
    expect(await send(enclave, handover)).toMatchObject({
      ok: false,
      failure: "unreachable",
      waits: true,
      unanswered: true,
    });
    expect(handover.bundle.some((b) => b !== 0)).toBe(true);
    expect(handover.ownerKey!.some((b) => b !== 0)).toBe(true);
  });

  it("gives up after a while and keeps what it holds for another try", async () => {
    const { enclave, server } = await keyed({ completes: Array.from({ length: 50 }, NOT_YET) });
    vi.useFakeTimers();
    const handover = held();
    const outcome = send(enclave, handover);
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ ok: false, failure: "not-on-chain", waits: true });
    expect(server.received.length).toBeGreaterThan(5);
    expect(server.received.length).toBeLessThan(30);
    expect(handover.bundle.some((b) => b !== 0)).toBe(true);
  });

  it("sends nothing more once the page is left", async () => {
    let gone = false;
    const { enclave, server } = await keyed({ completes: Array.from({ length: 50 }, NOT_YET) });
    vi.useFakeTimers();
    const outcome = send(enclave, held(), () => gone);
    await vi.advanceTimersByTimeAsync(100);
    gone = true;
    await vi.runAllTimersAsync();
    await outcome;
    expect(server.received).toHaveLength(1);
  });
});
