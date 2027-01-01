import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("./dcap", () => ({ verifyQuote: vi.fn(), fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })) }));

import { verifyQuote } from "./dcap";
import { runAttestationCheck } from "./check";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deriveEoaPrivateKey } from "../crypto";
import {
  continueUrl,
  ownerSignedKeys,
  parseContinueToken,
  sendAdmission,
  sendBundle,
  signAdmission,
  signVaultKeys,
} from "./send";
import {
  buildMockEnclave,
  MOCK_CONTINUE_TOKEN,
  MOCK_CS,
  MOCK_HOST,
  MOCK_PROFILE,
  stubEnclaveFetch,
} from "./mock-enclave.test-util";
import type { VerifiedEnclave } from "./types";

const TARGET = { cs: MOCK_CS, host: MOCK_HOST };
const bytes = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

afterEach(() => {
  vi.unstubAllGlobals();
});

async function checked(opts: Parameters<typeof stubEnclaveFetch>[1] = {}) {
  const mock = buildMockEnclave();
  const server = stubEnclaveFetch(mock, opts);
  vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
  const r = await runAttestationCheck(TARGET, MOCK_PROFILE, 1790000000);
  if (!r.ok) throw new Error(r.error.code);
  return { enclave: r.value, server };
}

describe("sendBundle", () => {
  it("sends what only the server can read, wipes the input and returns the token", async () => {
    const { enclave, server } = await checked();
    const bundle = bytes('{"secret":"bundle"}');
    expect(await sendBundle(enclave, bundle)).toEqual({ ok: true, continueToken: MOCK_CONTINUE_TOKEN });
    expect(server.received).toEqual(['{"secret":"bundle"}']);
    expect(bundle.every((b) => b === 0)).toBe(true);
    const post = server.calls.at(-1)!;
    expect(post.method).toBe("POST");
    expect(Object.keys(JSON.parse(post.body)).sort()).toEqual([
      "ciphertext",
      "client_pubkey",
      "nonce",
      "payload_type",
      "v",
    ]);
    expect(post.body).not.toContain("secret");
  });

  it("sends nothing to a look-alike of a checked server", async () => {
    const { enclave, server } = await checked();
    const before = server.calls.length;
    const bundle = bytes("x");
    await expect(sendBundle({ ...enclave } as VerifiedEnclave, bundle)).rejects.toThrow("nothing was sent");
    expect(server.calls.length).toBe(before);
    expect(bundle[0]).toBe(0);
  });

  it.each([
    [409, "already"],
    [404, "gone"],
    [410, "gone"],
    [400, "rejected"],
    [500, "rejected"],
  ])("HTTP %s is %s", async (status, failure) => {
    const { enclave } = await checked({ completeStatus: status });
    expect(await sendBundle(enclave, bytes("x"))).toEqual({ ok: false, failure, status });
  });

  const refusal = (status: number, error: unknown) => new Response(JSON.stringify({ error }), { status });

  it.each([
    [403, "invitation_needed", "invitation-needed"],
    [403, "invitation_not_valid", "invitation-refused"],
    [429, "too_many_tries", "too-many-tries"],
    [503, "full", "full"],
    [503, "busy", "busy"],
    [403, "account_not_accepted", "rejected"],
    [403, "vault_stopped", "stopped"],
    [403, undefined, "rejected"],
    [400, "invitation_needed", "rejected"],
  ])("reads a %i %s to the keys as %s", async (status, error, failure) => {
    const { enclave } = await checked({ completes: [refusal(status, error)] });
    expect(await sendBundle(enclave, bytes("x"))).toEqual({ ok: false, failure, status });
  });

  it.each([429, 502, 503, 504])("reads a %d from in front of the server as busy: try again", async (status) => {
    const { enclave } = await checked({ completes: [new Response("<html>Bad Gateway</html>", { status })] });
    expect(await sendBundle(enclave, bytes("x"))).toEqual({ ok: false, failure: "busy", status });
  });

  it("refuses a 200 without a well-formed token", async () => {
    const { enclave } = await checked({ completeBody: '{"v":1}' });
    expect(await sendBundle(enclave, bytes("x"))).toEqual({ ok: false, failure: "rejected", status: 200 });
  });

  it("says unreachable when the request gets no answer", async () => {
    const { enclave } = await checked();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await sendBundle(enclave, bytes("x"))).toEqual({ ok: false, failure: "unreachable" });
  });
});

describe("sendAdmission", () => {
  const ADMISSION = { v: 1 as const, owner: `0x${"ab".repeat(20)}`, signature: `0x${"cd".repeat(65)}` };
  const refusal = (status: number, error: unknown) => new Response(JSON.stringify({ error }), { status });
  const posted = (server: { calls: { url: string; body: string }[] }) =>
    server.calls.filter((c) => c.url.endsWith("/invitation")).map((c) => JSON.parse(c.body) as Record<string, unknown>);

  it("sends the signed first call, without a code until there is one", async () => {
    const { enclave, server } = await checked();
    expect(await sendAdmission(enclave, ADMISSION)).toEqual({ ok: true });
    expect(await sendAdmission(enclave, ADMISSION, " abcd\u2013efgh\u2014jkmn pqrs\n")).toEqual({ ok: true });
    expect(posted(server)).toEqual([ADMISSION, { ...ADMISSION, invitation: "ABCDEFGHJKMNPQRS" }]);
    expect(server.received).toEqual([]);
  });

  it("sends nothing to a look-alike of a checked server", async () => {
    const { enclave, server } = await checked();
    const before = server.calls.length;
    await expect(sendAdmission({ ...enclave } as VerifiedEnclave, ADMISSION)).rejects.toThrow("nothing was sent");
    expect(server.calls.length).toBe(before);
  });

  it.each([
    ["a recovery phrase", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"],
    ["a short phrase", "able acid also area"],
    ["too few characters", "ABCD-EFGH-JKMN"],
    ["too many", "ABCD-EFGH-JKMN-PQRS-T"],
    ["a letter that codes do not have", "ABCD-EFGH-JKMN-PQRL"],
    ["nothing", ""],
  ])("sends nothing when the code is %s", async (_name, typed) => {
    const { enclave, server } = await checked();
    const before = server.calls.length;
    expect(await sendAdmission(enclave, ADMISSION, typed)).toEqual({ ok: false, failure: "not-a-code" });
    expect(server.calls.length).toBe(before);
  });

  it.each([
    [403, "invitation_needed", "invitation-needed"],
    [403, "invitation_not_valid", "invitation-refused"],
    [403, "not_signed_by_the_owner", "rejected"],
    [403, "vault_stopped", "stopped"],
    [429, "too_many_tries", "too-many-tries"],
    [503, "full", "full"],
    [503, "busy", "unreachable"],
    [404, "no_such_session", "gone"],
    [410, undefined, "gone"],
    [409, "already_connected", "already"],
    [400, "not_readable", "rejected"],
    [200, undefined, "rejected"],
  ])("reads a %i %s as %s", async (status, error, failure) => {
    const { enclave } = await checked({ admits: [refusal(status, error)] });
    expect(await sendAdmission(enclave, ADMISSION)).toEqual({ ok: false, failure, status });
  });

  it("says unreachable when the request gets no answer", async () => {
    const { enclave } = await checked();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await sendAdmission(enclave, ADMISSION)).toEqual({ ok: false, failure: "unreachable" });
  });
});

describe("signAdmission", () => {
  it("signs for a checked server only", async () => {
    const key = new Uint8Array(32).fill(7);
    const { enclave } = await checked();
    expect(signAdmission(key, enclave).signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(() => signAdmission(key, { ...enclave } as VerifiedEnclave)).toThrow("nothing was sent");
  });
});

describe("the way back", () => {
  it("goes to the checked host", () => {
    expect(continueUrl(TARGET, MOCK_CONTINUE_TOKEN)).toBe(
      `https://${MOCK_HOST}/oauth/authorize/continue?cs=${MOCK_CS}&ct=${MOCK_CONTINUE_TOKEN}`,
    );
  });

  it("takes only a token of 32 bytes", () => {
    expect(parseContinueToken({ v: 1, continue_token: MOCK_CONTINUE_TOKEN })).toBe(MOCK_CONTINUE_TOKEN);
    for (const body of [null, {}, { v: 2, continue_token: MOCK_CONTINUE_TOKEN }, { v: 1, continue_token: "abc" }]) {
      expect(parseContinueToken(body)).toBeNull();
    }
  });
});

describe("a server with a key of its own", () => {
  const SESSION_KEY = `0x${"5a".repeat(20)}`;

  async function keyed(completes: (Response | null)[] = []) {
    const mock = buildMockEnclave({ sessionKey: SESSION_KEY });
    const server = stubEnclaveFetch(mock, { completes });
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const profile = { ...MOCK_PROFILE, accountImplementation: `0x${"12".repeat(20)}` };
    const r = await runAttestationCheck(TARGET, profile, 1790000000);
    if (!r.ok) throw new Error(r.error.code);
    return { enclave: r.value, server };
  }

  it("is sent the vault keys under their own payload type", async () => {
    const { enclave, server } = await keyed();
    expect(await sendBundle(enclave, bytes("{}"))).toEqual({ ok: true, continueToken: MOCK_CONTINUE_TOKEN });
    const sent = server.calls.find((c) => c.url.endsWith("/complete"))!;
    expect(JSON.parse(sent.body).payload_type).toBe("vault-keys-v1");
  });

  it.each([
    [409, "key_not_on_chain", "not-on-chain"],
    [503, "chain_unreachable", "not-on-chain"],
    [409, "already_connected", "already"],
  ])("reads %i %s as %s", async (status, error, failure) => {
    const { enclave } = await keyed([new Response(JSON.stringify({ error }), { status })]);
    expect(await sendBundle(enclave, bytes("{}"))).toEqual({ ok: false, failure, status });
  });
});

describe("the owner's signature on the vault keys", () => {
  // The same file holds the server to the same bytes.
  const vector = JSON.parse(
    readFileSync(resolve(__dirname, "../../../../tests/parity/fixtures/connect-keys-signature-v1.json"), "utf8"),
  );

  it("is sealed with the keys as the shared vector says", async () => {
    const ownerKey = await deriveEoaPrivateKey(vector.phrase);
    const binding = { server: vector.server, session: vector.session, sessionKey: vector.session_key };
    const plaintext = ownerSignedKeys(ownerKey, binding, bytes(vector.vault_keys));
    expect(text(plaintext)).toBe(vector.plaintext);
  });

  it("takes the server, session and key from the checked server, and wipes the unsigned bytes", async () => {
    const mock = buildMockEnclave({ sessionKey: `0x${"5A".repeat(20)}` });
    stubEnclaveFetch(mock);
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const profile = { ...MOCK_PROFILE, accountImplementation: `0x${"12".repeat(20)}` };
    const r = await runAttestationCheck(TARGET, profile, 1790000000);
    if (!r.ok) throw new Error(r.error.code);
    const ownerKey = await deriveEoaPrivateKey(vector.phrase);
    const unsigned = bytes(vector.vault_keys);
    const signed = text(signVaultKeys(ownerKey, r.value, unsigned));
    expect(unsigned.every((b) => b === 0)).toBe(true);
    const binding = { server: MOCK_HOST, session: MOCK_CS, sessionKey: `0x${"5a".repeat(20)}` };
    expect(signed).toBe(text(ownerSignedKeys(ownerKey, binding, bytes(vector.vault_keys))));
    expect(signed).not.toBe(vector.plaintext);
    expect(() => signVaultKeys(ownerKey, { ...r.value } as VerifiedEnclave, bytes("{}"))).toThrow("nothing was sent");
  });
});
