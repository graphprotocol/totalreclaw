import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("./dcap", () => ({ verifyQuote: vi.fn(), fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })) }));

import { fetchCollateral, verifyQuote } from "./dcap";
import { findApproved } from "./approved";
import { runAttestationCheck, assertVerified } from "./check";
import { STAGING_PROFILE } from "./config";
import {
  buildMockEnclave,
  MOCK_APP_ID,
  MOCK_APPROVED,
  MOCK_CS,
  MOCK_HOST,
  MOCK_KEY_PROVIDER,
  MOCK_PROFILE,
  stubEnclaveFetch,
} from "./mock-enclave.test-util";
import type { Verified, VerifiedEnclave } from "./types";

const TARGET = { cs: MOCK_CS, host: MOCK_HOST };
const mock = buildMockEnclave();
const verified: Verified = {
  tcb: "UpToDate",
  advisories: [],
  tcbEvalNum: 20,
  mrtd: MOCK_APPROVED.mrtd,
  rtmr: [MOCK_APPROVED.rtmr0, MOCK_APPROVED.rtmr1, MOCK_APPROVED.rtmr2, "00".repeat(48)],
  appId: MOCK_APP_ID,
  composeHash: MOCK_APPROVED.compose_hash,
  osImageHash: MOCK_APPROVED.os_image_hash,
  keyProvider: MOCK_KEY_PROVIDER,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("findApproved", () => {
  it("finds the entry that equals every measured value", () => {
    expect(findApproved(verified, mock.att, [MOCK_APPROVED])).toBe(MOCK_APPROVED);
  });

  it.each(["mrtd", "rtmr0", "rtmr1", "rtmr2", "compose_hash", "os_image_hash", "key_provider", "key_provider_id", "app_id"] as const)(
    "refuses another %s",
    (field) => {
      expect(findApproved(verified, mock.att, [{ ...MOCK_APPROVED, [field]: "ff" }])).toBeNull();
    },
  );

  it("refuses a server without a key provider event or its id, and an empty list", () => {
    expect(findApproved({ ...verified, keyProvider: '{"name":"kms"}' }, mock.att, [MOCK_APPROVED])).toBeNull();
    expect(findApproved({ ...verified, keyProvider: undefined }, mock.att, [MOCK_APPROVED])).toBeNull();
    expect(findApproved({ ...verified, keyProvider: "kms" }, mock.att, [MOCK_APPROVED])).toBeNull();
    expect(findApproved(verified, mock.att, [])).toBeNull();
  });

  it("refuses a response OS image that differs from the measured one", () => {
    expect(findApproved({ ...verified, osImageHash: "09".repeat(32) }, mock.att, [MOCK_APPROVED])).toBeNull();
  });
});

describe("runAttestationCheck", () => {
  it("gives a checked server for an approved version", async () => {
    stubEnclaveFetch(mock);
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await runAttestationCheck(TARGET, MOCK_PROFILE, 1790000000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.measurementId).toBe("test");
    expect(r.value.assistant).toBe("Grok");
    expect(() => assertVerified(r.value)).not.toThrow();
    // A copy is not the checked server.
    expect(() => assertVerified({ ...r.value } as VerifiedEnclave)).toThrow();
  });

  it("refuses with the staging profile as shipped: nothing is approved yet", async () => {
    stubEnclaveFetch(mock);
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    const r = await runAttestationCheck(TARGET, STAGING_PROFILE, 1790000000);
    expect(r.ok === false && r.error.code).toBe("measurement-not-approved");
  });

  it("stops when Intel's collateral cannot be fetched", async () => {
    stubEnclaveFetch(mock);
    vi.mocked(fetchCollateral).mockResolvedValueOnce({ ok: false, error: { code: "collateral-unavailable" } });
    const r = await runAttestationCheck(TARGET, MOCK_PROFILE, 1790000000);
    expect(r).toEqual({ ok: false, error: { code: "collateral-unavailable" } });
  });
});

describe("a server with a key of its own", () => {
  const SESSION_KEY = `0x${"5a".repeat(20)}`;
  const withAccountCode = { ...MOCK_PROFILE, accountImplementation: `0x${"12".repeat(20)}` };

  async function check(mock: ReturnType<typeof buildMockEnclave>, profile = withAccountCode) {
    stubEnclaveFetch(mock);
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: mock.quoteCheck });
    return runAttestationCheck({ cs: MOCK_CS, host: MOCK_HOST }, profile, 1790000000);
  }

  it("is taken with the key that its proof binds", async () => {
    const r = await check(buildMockEnclave({ sessionKey: SESSION_KEY }));
    expect(r.ok && r.value.sessionKey).toBe(SESSION_KEY);
  });

  it("has no key when it names none, for a build without account code", async () => {
    const r = await check(buildMockEnclave(), MOCK_PROFILE);
    expect(r.ok && r.value.sessionKey).toBeNull();
  });

  it("must name one to a build with account code, which never sends the owner key", async () => {
    const r = await check(buildMockEnclave());
    expect(r).toMatchObject({ ok: false, error: { code: "attestation-malformed", detail: "session_key" } });
  });

  it("is refused with another key than the proof's", async () => {
    const mock = buildMockEnclave({ sessionKey: SESSION_KEY });
    mock.att.session_key = `0x${"6b".repeat(20)}`;
    expect(await check(mock)).toMatchObject({ ok: false, error: { code: "report-data-mismatch" } });
  });

  it.each(["0x12", `0x${"zz".repeat(20)}`, 5, null])("refuses the session key %j", async (value) => {
    const mock = buildMockEnclave();
    (mock.att as unknown as Record<string, unknown>).session_key = value;
    expect(await check(mock)).toMatchObject({ ok: false, error: { code: "attestation-malformed" } });
  });

  it("is refused by a build that has no account code for its key", async () => {
    const r = await check(buildMockEnclave({ sessionKey: SESSION_KEY }), MOCK_PROFILE);
    expect(r).toMatchObject({ ok: false, error: { code: "attestation-malformed", detail: "session_key" } });
  });
});
