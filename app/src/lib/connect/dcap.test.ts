/**
 * Real Intel DCAP verification of a real TDX quote
 * (__fixtures__/dcap-sample-tdx.json, from Phala-Network/dcap-qvl sample/),
 * run through @phala/dcap-qvl's BROWSER code path (`window` defined before
 * the library loads).
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import fixture from "./__fixtures__/dcap-sample-tdx.json";
import {
  checkTcbPolicy,
  fetchCollateral,
  loadDcap,
  parseProxyCollateral,
  tcbEvalNumOf,
  verifyQuote,
  type Collateral,
} from "./dcap";
import type { Policy } from "./types";

vi.stubGlobal("window", globalThis);

const QUOTE = new Uint8Array(Buffer.from(fixture.quote_hex, "hex"));
const COLLATERAL = fixture.collateral as unknown as Collateral;
const NOW = fixture.now_secs; // 1751000000 — inside the sample collateral's validity window
const POLICY: Policy = { allowedTcb: ["UpToDate", "SWHardeningNeeded"], minTcbEvalNum: 17, pccs: "phala-then-proxy" };

beforeAll(async () => {
  const lib = await loadDcap();
  expect(lib.isBrowser).toBe(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("verifyQuote — Intel sample quote", () => {
  it("verifies UpToDate and returns the measured registers", async () => {
    const r = await verifyQuote(QUOTE, COLLATERAL, NOW, POLICY);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.tcb).toBe("UpToDate");
    expect(r.value.tcbEvalNum).toBe(17);
    expect(r.value.mrtd).toBe(
      "91eb2b44d141d4ece09f0c75c2c53d247a3c68edd7fafe8a3520c942a604a407de03ae6dc5f87f27428b2538873118b7",
    );
    expect(r.value.rtmr[0]).toBe(
      "44c0197b39157fdd7a4dcc44767f9d6b0bb3977c7a8e347b8492f827fe9d9e5c48aca29b220b80b6a540cf994b9bc9c0",
    );
    expect(r.value.rtmr[3]).toBe("00".repeat(48));
    expect(Buffer.from(r.value.reportData).toString("hex")).toBe(
      "9a9d48e7f6799642d3d1b34e1e5e1742d4bb02dd6ddd551862c1211d35c304f9eca3efdbb481601c163cf52493d6e44aed55d51ec39b7e518fadb92c2b523f20",
    );
  });

  it("refuses collateral older than the minimum TCB evaluation number", async () => {
    const r = await verifyQuote(QUOTE, COLLATERAL, NOW, { ...POLICY, minTcbEvalNum: 18 });
    expect(r).toEqual({ ok: false, error: { code: "stale-collateral", detail: "tcbEvaluationDataNumber 17 < 18" } });
  });

  it("refuses a TCB status the policy does not allow", async () => {
    const r = await verifyQuote(QUOTE, COLLATERAL, NOW, { ...POLICY, allowedTcb: ["SWHardeningNeeded"] });
    expect(r).toEqual({ ok: false, error: { code: "tcb-rejected", detail: "UpToDate" } });
  });

  it.each(["tcb_info_issuer_chain", "qe_identity_issuer_chain"] as const)(
    "refuses another certificate as the signer in %s",
    async (field) => {
      const inQuote = Buffer.from(QUOTE)
        .toString("latin1")
        .match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----\n?/g)!;
      expect(inQuote).toHaveLength(3);
      const r = await verifyQuote(QUOTE, { ...COLLATERAL, [field]: inQuote.join("") }, NOW, POLICY);
      expect(r).toMatchObject({ ok: false, error: { code: "quote-invalid" } });
      if (!r.ok) expect(r.error.detail).toContain("issued directly by the root CA");
    },
  );

  it("rejects a quote with one flipped byte", async () => {
    const bad = new Uint8Array(QUOTE);
    bad[600] ^= 1;
    const r = await verifyQuote(bad, COLLATERAL, NOW, POLICY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("quote-invalid");
  });

  it("rejects collateral whose TCB info was edited (evaluation number cannot be forged)", async () => {
    const edited = {
      ...COLLATERAL,
      tcb_info: COLLATERAL.tcb_info.replace('"tcbEvaluationDataNumber":17', '"tcbEvaluationDataNumber":99'),
    };
    const r = await verifyQuote(QUOTE, edited, NOW, POLICY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("quote-invalid");
  });

  it.each([
    ["after the collateral expired", 1753000000],
    ["before the collateral was issued", 1700000000],
  ])("maps a clock %s to clock-skew", async (_n, now) => {
    const r = await verifyQuote(QUOTE, COLLATERAL, now, POLICY);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("clock-skew");
  });
});

describe("checkTcbPolicy", () => {
  it.each(["OutOfDate", "ConfigurationNeeded", "ConfigurationAndSWHardeningNeeded", "OutOfDateConfigurationNeeded", "TDRelaunchAdvised", "TDRelaunchAdvisedConfigurationNeeded", "Revoked", "Unknown"] as const)(
    "rejects %s",
    (status) => {
      expect(checkTcbPolicy(status, 20, { ...POLICY, minTcbEvalNum: 20 })).toEqual({
        ok: false,
        error: { code: "tcb-rejected", detail: status },
      });
    },
  );

  it("accepts SWHardeningNeeded (advisories are surfaced, not fatal)", () => {
    expect(checkTcbPolicy("SWHardeningNeeded", 20, { ...POLICY, minTcbEvalNum: 20 })).toEqual({ ok: true, value: undefined });
  });
});

describe("collateral", () => {
  it("reads the evaluation number of the sample collateral", () => {
    expect(tcbEvalNumOf(COLLATERAL)).toBe(17);
    expect(tcbEvalNumOf({ ...COLLATERAL, tcb_info: "not json" })).toBe(-1);
  });

  it("parseProxyCollateral accepts the nine-field shape and rejects anything else", () => {
    expect(parseProxyCollateral(fixture.collateral)).not.toBeNull();
    const { pck_crl: _drop, ...missing } = fixture.collateral;
    expect(parseProxyCollateral(missing)).toBeNull();
    expect(parseProxyCollateral({ ...fixture.collateral, root_ca_crl: "zz" })).toBeNull();
    expect(parseProxyCollateral(null)).toBeNull();
  });

  it("proxy policy fetches /connect/{cs}/collateral from the enclave", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL) => new Response(JSON.stringify(fixture.collateral), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await fetchCollateral(QUOTE, { cs: "Q0FGRUNBRkVDQUZFQ0FGRQ", host: "enclave-staging.totalreclaw.xyz" }, { ...POLICY, pccs: "proxy" });
    expect(r.ok).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://enclave-staging.totalreclaw.xyz/connect/Q0FGRUNBRkVDQUZFQ0FGRQ/collateral",
    );
    vi.unstubAllGlobals();
    vi.stubGlobal("window", globalThis);
  });

  it("phala-then-proxy falls back to the proxy when Phala PCCS fails", async () => {
    const lib = await loadDcap();
    vi.spyOn(lib, "getCollateral").mockRejectedValue(new Error("pccs down"));
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(fixture.collateral), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await fetchCollateral(QUOTE, { cs: "Q0FGRUNBRkVDQUZFQ0FGRQ", host: "enclave-staging.totalreclaw.xyz" }, POLICY);
    expect(r.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    vi.stubGlobal("window", globalThis);
  });

  it("phala-only policy does not fall back, and a failing proxy is collateral-unavailable", async () => {
    const lib = await loadDcap();
    vi.spyOn(lib, "getCollateral").mockRejectedValue(new Error("pccs down"));
    const fetchMock = vi.fn(async () => new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const target = { cs: "Q0FGRUNBRkVDQUZFQ0FGRQ", host: "enclave-staging.totalreclaw.xyz" };
    const phalaOnly = await fetchCollateral(QUOTE, target, { ...POLICY, pccs: "phala" });
    expect(phalaOnly.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    const proxy = await fetchCollateral(QUOTE, target, POLICY);
    expect(proxy.ok).toBe(false);
    if (!proxy.ok) expect(proxy.error.code).toBe("collateral-unavailable");
    vi.unstubAllGlobals();
    vi.stubGlobal("window", globalThis);
  });
});
