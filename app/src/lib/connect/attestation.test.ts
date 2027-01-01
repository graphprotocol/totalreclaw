/**
 * The proof checks (report_data, RTMR3, compose hash, disk) against the
 * stand-in. `./dcap`'s `verifyQuote` is mocked (a mock cannot carry an
 * Intel signature); the real DCAP path is covered by dcap.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("./dcap", () => ({ verifyQuote: vi.fn() }));

import { verifyQuote } from "./dcap";
import {
  CONNECT_REPORT_DATA_DOMAIN,
  expectedReportData,
  fetchAttestation,
  parseAttestationResp,
  settingsReportData,
  verifyEnclaveAttestation,
} from "./attestation";
import { STAGING_PROFILE } from "./config";
import {
  buildMockEnclave,
  MOCK_COMPOSE_HASH,
  MOCK_CS,
  MOCK_HOST,
  MOCK_KEY_PROVIDER,
  MOCK_NONCE,
  stubEnclaveFetch,
} from "./mock-enclave.test-util";
import { toHex } from "./bytes";

const POLICY = STAGING_PROFILE.policy;
const COLLATERAL = {} as never;

beforeEach(() => {
  vi.mocked(verifyQuote).mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("expectedReportData", () => {
  it("is SHA-256(\"tr-connect-v2\" ‖ cs ‖ eph_pub ‖ assistant) ‖ nonce (64 bytes)", () => {
    expect(CONNECT_REPORT_DATA_DOMAIN).toBe("tr-connect-v2");
    const ephPub = new Uint8Array(Buffer.from("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f", "hex"));
    const rd = expectedReportData(MOCK_CS, ephPub, "grok", new Uint8Array(32).fill(7));
    expect(rd.length).toBe(64);
    expect(toHex(rd.slice(0, 32))).toBe("138775b9d8f3ecd19caf3836541e8a2efc817b32f36af54f33d97d3916a6ecdb");
    expect(toHex(rd.slice(32))).toBe("07".repeat(32));
  });
});

describe("parseAttestationResp", () => {
  it("accepts the mock enclave's response", () => {
    const { att } = buildMockEnclave();
    expect(parseAttestationResp(att)).toEqual({ ok: true, value: att });
  });

  it("lower-cases hashes and strips a 0x quote prefix", () => {
    const { att } = buildMockEnclave();
    const r = parseAttestationResp({ ...att, quote: "0x" + att.quote.toUpperCase(), compose_hash: att.compose_hash.toUpperCase() });
    expect(r.ok && r.value.quote).toBe(att.quote);
    expect(r.ok && r.value.compose_hash).toBe(att.compose_hash);
  });

  it.each([
    ["eph_pub", "short"],
    ["nonce", Buffer.alloc(31).toString("base64url")],
    ["compose_hash", "zz"],
    ["quote", "xyz"],
    ["event_log", 5],
    ["assistant", "claude"],
    ["assistant", undefined],
  ])("rejects a bad %s", (field, value) => {
    const { att } = buildMockEnclave();
    const r = parseAttestationResp({ ...att, [field]: value });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toEqual({ code: "attestation-malformed", detail: field });
  });
});

describe("settingsReportData", () => {
  it("is what the server puts into the quote of its proof for Settings", () => {
    const vector = JSON.parse(
      readFileSync(resolve(__dirname, "../../../../tests/parity/fixtures/settings-proof-v1.json"), "utf8"),
    ) as { eph_pub: string; nonce: string; report_data: string };
    const bytes = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));
    const data = settingsReportData(bytes(vector.eph_pub), bytes(vector.nonce));
    expect(Buffer.from(data).toString("hex")).toBe(vector.report_data);
  });
});

describe("fetchAttestation", () => {
  it("GETs /connect/{cs}/attestation without credentials", async () => {
    const mock = buildMockEnclave();
    const { calls } = stubEnclaveFetch(mock);
    const r = await fetchAttestation({ cs: MOCK_CS, host: MOCK_HOST });
    expect(r.ok).toBe(true);
    expect(calls[0].url).toBe(`https://${MOCK_HOST}/connect/${MOCK_CS}/attestation`);
    expect(calls[0].method).toBe("GET");
  });

  it.each([404, 410])("HTTP %s means the session is gone", async (status) => {
    stubEnclaveFetch(buildMockEnclave(), { attestation: () => new Response("gone", { status }) });
    expect(await fetchAttestation({ cs: MOCK_CS, host: MOCK_HOST })).toEqual({
      ok: false,
      error: { code: "link-dead", detail: `HTTP ${status}` },
    });
  });

  it("maps HTTP errors and non-JSON bodies to typed errors", async () => {
    const mock = buildMockEnclave();
    stubEnclaveFetch(mock, { attestation: () => new Response("down", { status: 502 }) });
    expect(await fetchAttestation({ cs: MOCK_CS, host: MOCK_HOST })).toEqual({
      ok: false,
      error: { code: "attestation-unreachable", detail: "HTTP 502" },
    });
    stubEnclaveFetch(mock, { attestation: () => new Response("<html>", { status: 200 }) });
    const r = await fetchAttestation({ cs: MOCK_CS, host: MOCK_HOST });
    expect(r.ok === false && r.error.code).toBe("attestation-malformed");
  });
});

describe("verifyEnclaveAttestation", () => {
  it("accepts a quote bound to this session's key and nonce", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.composeHash).toBe(MOCK_COMPOSE_HASH);
    expect(r.value.appId).toBe("a1".repeat(20));
    expect(r.value.keyProvider).toBe(MOCK_KEY_PROVIDER);
    expect(r.value.rtmr[3]).toBe(mock.quoteCheck.rtmr[3]);
  });

  it("passes quote-verification errors through unchanged (fail closed)", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({ ok: false, error: { code: "tcb-rejected", detail: "OutOfDate" } });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "tcb-rejected", detail: "OutOfDate" } });
  });

  it("rejects a quote issued for a different connect session", async () => {
    const mock = buildMockEnclave({ bindCs: "b3RoZXJzZXNzaW9uaWQwMDAw" });
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });

  it("rejects a response whose eph_pub was swapped (key not bound in the quote)", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const swapped = { ...mock.att, eph_pub: Buffer.alloc(32, 9).toString("base64url") };
    const r = await verifyEnclaveAttestation(swapped, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });

  it("rejects a response that names another assistant than the quote", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const swapped = { ...mock.att, assistant: "muse" };
    const r = await verifyEnclaveAttestation(swapped, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });

  it("rejects a different nonce", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: new Uint8Array(32) }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });

  it("rejects an event log that does not replay to the quote's RTMR3", async () => {
    const mock = buildMockEnclave();
    vi.mocked(verifyQuote).mockResolvedValue({
      ok: true,
      value: { ...mock.quoteCheck, rtmr: [mock.quoteCheck.rtmr[0], mock.quoteCheck.rtmr[1], mock.quoteCheck.rtmr[2], "ff".repeat(48)] },
    });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "rtmr3-mismatch" } });
  });

  it.each([
    ["an unencrypted disk", "0"],
    ["no disk event", null],
    ["an odd disk value", "true"],
  ])("rejects %s", async (_name, storageEncrypted) => {
    const mock = buildMockEnclave({ storageEncrypted });
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "storage-not-encrypted" } });
  });

  it("rejects a response compose_hash that differs from the measured one", async () => {
    const mock = buildMockEnclave({ composeHashInEvents: "c1".repeat(32) });
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await verifyEnclaveAttestation(mock.att, { id: MOCK_CS, nonce: MOCK_NONCE }, POLICY, COLLATERAL, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "compose-hash-mismatch" } });
  });
});
