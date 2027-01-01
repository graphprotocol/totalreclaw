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
    expect(findApproved(verified, mock.att, [{ ...MOCK_APPROVED, app_id: MOCK_APP_ID }])).not.toBeNull();
  });

  it.each(["mrtd", "rtmr0", "rtmr1", "rtmr2", "compose_hash", "os_image_hash", "key_provider"] as const)(
    "refuses another %s",
    (field) => {
      expect(findApproved(verified, mock.att, [{ ...MOCK_APPROVED, [field]: "ff" }])).toBeNull();
    },
  );

  it("refuses another app id, a server without a key provider event and an empty list", () => {
    expect(findApproved(verified, mock.att, [{ ...MOCK_APPROVED, app_id: "b2".repeat(20) }])).toBeNull();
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
