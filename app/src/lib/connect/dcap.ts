/**
 * Intel TDX quote verification in the browser.
 *
 * `@phala/dcap-qvl` (pure JS, pinned exactly) is loaded by dynamic
 * `import()` so that its size stays out of the chunks of the other pages.
 * The JS port accepts every TCB status except
 * Revoked/Unknown, so the policy here is ours: accept only
 * `policy.allowedTcb`, require `tcbEvaluationDataNumber >= policy.minTcbEvalNum`
 * of both the TCB info and the QE identity, and reject debug, migratable and
 * performance-monitored TDs, a non-zero `mr_signer_seam` and a non-zero
 * `mr_service_td`.
 * Parsed fields only — never byte offsets (v4 and v5 quotes differ).
 */
import type { Collateral as DcapCollateral } from "@phala/dcap-qvl";
import { enclaveBaseUrl } from "./config";
import { isAllZero, toHex } from "./bytes";
import { err, ok, type ConnectTarget, type Hex, type Policy, type Result, type TcbStatus, type VerifyError } from "./types";

type DcapLib = typeof import("@phala/dcap-qvl");
export type Collateral = DcapCollateral;

let libPromise: Promise<DcapLib> | null = null;

/** Lazy, memoized load of the verifier (CJS module — unwrap `default` when bundled). */
export function loadDcap(): Promise<DcapLib> {
  if (!libPromise) {
    libPromise = import("@phala/dcap-qvl").then((m) => {
      const mod = m as unknown as { default?: DcapLib } & DcapLib;
      return mod.default ?? mod;
    });
  }
  return libPromise;
}

/** Fields read from the verified TD report (hex, lowercase). */
export interface QuoteCheck {
  tcb: TcbStatus;
  advisories: string[];
  tcbEvalNum: number;
  mrtd: Hex;
  rtmr: [Hex, Hex, Hex, Hex];
  reportData: Uint8Array;
}

/**
 * The older `tcbEvaluationDataNumber` of the (signature-verified) TCB info and
 * QE identity. -1 if one is unreadable.
 */
export function tcbEvalNumOf(collateral: Collateral): number {
  return Math.min(evalNum(collateral.tcb_info), evalNum(collateral.qe_identity));
}

function evalNum(json: string): number {
  try {
    const n = (JSON.parse(json) as { tcbEvaluationDataNumber?: unknown }).tcbEvaluationDataNumber;
    return typeof n === "number" && Number.isInteger(n) ? n : -1;
  } catch {
    return -1;
  }
}

/** Our TCB policy on top of dcap-qvl's verdict. */
export function checkTcbPolicy(tcb: TcbStatus, tcbEvalNum: number, policy: Policy): Result<void, VerifyError> {
  if (!policy.allowedTcb.includes(tcb)) return err({ code: "tcb-rejected", detail: tcb });
  if (tcbEvalNum < policy.minTcbEvalNum) {
    return err({ code: "stale-collateral", detail: `tcbEvaluationDataNumber ${tcbEvalNum} < ${policy.minTcbEvalNum}` });
  }
  return ok(undefined);
}

/**
 * Intel signs its TCB data with one certificate, issued by its root. The
 * library checks the chain; this holds the signer to that certificate.
 */
function isIntelTcbSigner(lib: DcapLib, chain: string): boolean {
  const utils = lib.utils as unknown as {
    extractCerts(chain: string): Uint8Array[];
    getCertIssuer(der: Uint8Array): string;
    Certificate: {
      decode(der: Uint8Array, encoding: "der"): { tbsCertificate: { subject: { value?: { value?: unknown } }[][] } };
    };
  };
  try {
    const [signer] = utils.extractCerts(chain);
    const subject = utils.Certificate.decode(signer, "der").tbsCertificate.subject.flat();
    return (
      subject.some((part) => part.value?.value === "Intel SGX TCB Signing") &&
      utils.getCertIssuer(signer).startsWith("Intel SGX Root CA,")
    );
  } catch {
    return false;
  }
}

const CLOCK_ERROR_RE = /expired|in the future|not yet valid/i;

/**
 * Verify a TDX quote against collateral at `nowSecs` and apply the policy.
 * Never throws for a bad quote — returns a typed error instead.
 */
export async function verifyQuote(
  quote: Uint8Array,
  collateral: Collateral,
  nowSecs: number,
  policy: Policy,
): Promise<Result<QuoteCheck, VerifyError>> {
  const lib = await loadDcap();
  let verified: ReturnType<InstanceType<DcapLib["QuoteVerifier"]>["verify"]>;
  try {
    verified = lib.QuoteVerifier.newProd().allowDebug(false).allowServiceTd(false).verify(quote, collateral, nowSecs);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (CLOCK_ERROR_RE.test(message)) return err({ code: "clock-skew", detail: message });
    return err({ code: "quote-invalid", detail: message });
  }

  if (![collateral.tcb_info_issuer_chain, collateral.qe_identity_issuer_chain].every((c) => isIntelTcbSigner(lib, c))) {
    return err({ code: "quote-invalid", detail: "collateral signer is not Intel's TCB signing certificate" });
  }

  const td15 = verified.report.asTd15();
  const td = td15 ? td15.base : verified.report.asTd10();
  if (!td) return err({ code: "quote-invalid", detail: "not a TDX quote" });
  if (td15 && !isAllZero(td15.mrServiceTd)) return err({ code: "debug-or-seam", detail: "mr_service_td is not zero" });
  if (!isAllZero(td.mrSignerSeam)) return err({ code: "debug-or-seam", detail: "mr_signer_seam is not zero" });
  // TD attributes, little endian: bit 0 DEBUG, bit 29 MIGRATABLE, bit 63 PERFMON.
  if ((td.tdAttributes[0] & 0x01) !== 0) return err({ code: "debug-or-seam", detail: "debug TD" });
  if ((td.tdAttributes[3] & 0x20) !== 0) return err({ code: "debug-or-seam", detail: "migratable TD" });
  if ((td.tdAttributes[7] & 0x80) !== 0) return err({ code: "debug-or-seam", detail: "performance monitoring is on" });

  const tcbEvalNum = tcbEvalNumOf(collateral);
  const policyCheck = checkTcbPolicy(verified.status, tcbEvalNum, policy);
  if (!policyCheck.ok) return policyCheck;

  return ok({
    tcb: verified.status,
    advisories: [...verified.advisory_ids],
    tcbEvalNum,
    mrtd: toHex(td.mrTd),
    rtmr: [toHex(td.rtMr0), toHex(td.rtMr1), toHex(td.rtMr2), toHex(td.rtMr3)],
    reportData: new Uint8Array(td.reportData),
  });
}

const COLLATERAL_KEYS = [
  "pck_crl_issuer_chain",
  "root_ca_crl",
  "pck_crl",
  "tcb_info_issuer_chain",
  "tcb_info",
  "tcb_info_signature",
  "qe_identity_issuer_chain",
  "qe_identity",
  "qe_identity_signature",
] as const;
const HEX_COLLATERAL_KEYS = new Set(["root_ca_crl", "pck_crl", "tcb_info_signature", "qe_identity_signature"]);

/** Shape-check collateral served by the enclave proxy (all nine fields, strings, binary ones hex). */
export function parseProxyCollateral(json: unknown): Collateral | null {
  if (typeof json !== "object" || json === null) return null;
  const rec = json as Record<string, unknown>;
  for (const key of COLLATERAL_KEYS) {
    const v = rec[key];
    if (typeof v !== "string" || v.length === 0) return null;
    if (HEX_COLLATERAL_KEYS.has(key) && !/^[0-9a-fA-F]+$/.test(v)) return null;
  }
  const out: Record<string, string> = {};
  for (const key of COLLATERAL_KEYS) out[key] = rec[key] as string;
  return out as unknown as Collateral;
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Collateral per policy: Phala PCCS first, then the server's
 * `/connect/{cs}/collateral` pass-through. `verifyQuote` checks it against
 * Intel's root certificate, and `minTcbEvalNum` its age.
 */
export async function fetchCollateral(
  quote: Uint8Array,
  target: ConnectTarget,
  policy: Policy,
  timeoutMs = 20_000,
): Promise<Result<Collateral, VerifyError>> {
  let phalaError = "";
  if (policy.pccs !== "proxy") {
    try {
      const lib = await loadDcap();
      return ok(await withTimeout(lib.getCollateral(lib.PHALA_PCCS_URL, quote), timeoutMs, "Phala PCCS"));
    } catch (e) {
      phalaError = e instanceof Error ? e.message : String(e);
      if (policy.pccs === "phala") return err({ code: "collateral-unavailable", detail: phalaError });
    }
  }
  try {
    const res = await fetch(`${enclaveBaseUrl(target)}/connect/${encodeURIComponent(target.cs)}/collateral`, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return err({ code: "collateral-unavailable", detail: `proxy HTTP ${res.status}; ${phalaError}` });
    const collateral = parseProxyCollateral(await res.json());
    if (!collateral) return err({ code: "collateral-unavailable", detail: "proxy collateral malformed" });
    return ok(collateral);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return err({ code: "collateral-unavailable", detail: `${message}; ${phalaError}` });
  }
}
