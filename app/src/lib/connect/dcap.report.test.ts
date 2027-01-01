/**
 * What the page refuses in a quote that Intel's signature accepts. Such a quote
 * cannot be made here, so the verifier is replaced by one that reports it.
 * The real verification is in dcap.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import type { Policy } from "./types";

const report = vi.hoisted(() => ({ td: {} as Record<string, unknown>, serviceTd: null as Uint8Array | null }));

vi.mock("@phala/dcap-qvl", () => {
  const verifier = {
    allowDebug: () => verifier,
    allowServiceTd: () => verifier,
    verify: () => ({
      status: "UpToDate",
      advisory_ids: [],
      report: {
        asTd15: () => (report.serviceTd ? { base: report.td, mrServiceTd: report.serviceTd } : null),
        asTd10: () => report.td,
      },
    }),
  };
  // A "certificate" here is its chain's text: "<subject>|<issuer>".
  const names = (der: Uint8Array) => new TextDecoder().decode(der).split("|");
  const utils = {
    extractCerts: (chain: string) => [new TextEncoder().encode(chain)],
    getCertIssuer: (der: Uint8Array) => `${names(der)[1]}, Intel Corporation`,
    Certificate: { decode: (der: Uint8Array) => ({ tbsCertificate: { subject: [[{ value: { value: names(der)[0] } }]] } }) },
  };
  return { default: { QuoteVerifier: { newProd: () => verifier }, utils } };
});

const { verifyQuote } = await import("./dcap");

const POLICY: Policy = { allowedTcb: ["UpToDate"], minTcbEvalNum: 20, pccs: "phala-then-proxy" };
const numbered = (n: number) => JSON.stringify({ tcbEvaluationDataNumber: n });
const SIGNER = "Intel SGX TCB Signing|Intel SGX Root CA";
const collateral = (tcb = 20, qe = 20, tcbSigner = SIGNER, qeSigner = SIGNER) =>
  ({
    tcb_info: numbered(tcb),
    qe_identity: numbered(qe),
    tcb_info_issuer_chain: tcbSigner,
    qe_identity_issuer_chain: qeSigner,
  }) as unknown as Parameters<typeof verifyQuote>[1];

const zeros = (n: number) => new Uint8Array(n);
const withByte = (n: number, at: number, value: number) => {
  const a = zeros(n);
  a[at] = value;
  return a;
};
/** The attributes of an ordinary TD (SEPT_VE_DISABLE, bit 28). */
const ORDINARY = () => withByte(8, 3, 0x10);

async function check(
  over: {
    td?: Record<string, unknown>;
    serviceTd?: Uint8Array;
    tcb?: number;
    qe?: number;
    tcbSigner?: string;
    qeSigner?: string;
  } = {},
) {
  report.td = {
    mrSignerSeam: zeros(48),
    tdAttributes: ORDINARY(),
    mrTd: zeros(48),
    rtMr0: zeros(48),
    rtMr1: zeros(48),
    rtMr2: zeros(48),
    rtMr3: zeros(48),
    reportData: zeros(64),
    ...over.td,
  };
  report.serviceTd = over.serviceTd ?? null;
  return verifyQuote(zeros(8), collateral(over.tcb, over.qe, over.tcbSigner, over.qeSigner), 0, POLICY);
}

describe("verifyQuote — refused TD reports", () => {
  it("accepts an ordinary one", async () => {
    expect((await check()).ok).toBe(true);
    expect((await check({ serviceTd: zeros(48) })).ok).toBe(true);
  });

  it.each([
    ["a debug TD", { td: { tdAttributes: withByte(8, 0, 0x01) } }],
    ["a migratable TD", { td: { tdAttributes: withByte(8, 3, 0x20) } }],
    ["a TD with performance monitoring", { td: { tdAttributes: withByte(8, 7, 0x80) } }],
    ["a foreign SEAM module", { td: { mrSignerSeam: withByte(48, 5, 1) } }],
    ["a service TD", { serviceTd: withByte(48, 0, 1) }],
  ])("refuses %s", async (_name, over) => {
    expect(await check(over)).toMatchObject({ ok: false, error: { code: "debug-or-seam" } });
  });

  it.each([
    ["another subject", "Intel SGX PCK Certificate|Intel SGX Root CA"],
    ["another issuer", "Intel SGX TCB Signing|Intel SGX PCK Platform CA"],
  ])("refuses Intel's data signed by a certificate with %s", async (_name, signer) => {
    expect(await check({ tcbSigner: signer })).toMatchObject({ ok: false, error: { code: "quote-invalid" } });
    expect(await check({ qeSigner: signer })).toMatchObject({ ok: false, error: { code: "quote-invalid" } });
  });

  it.each([
    ["TCB info", { tcb: 19 }],
    ["QE identity", { qe: 19 }],
  ])("refuses an old %s", async (_name, over) => {
    expect(await check(over)).toMatchObject({ ok: false, error: { code: "stale-collateral" } });
  });
});
