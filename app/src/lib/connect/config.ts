/**
 * Connect page: which builds have it, and what it accepts.
 *
 * Only the staging build has a profile. A production build does not contain
 * the page at all (vite.config.ts). The server is never trusted for any of
 * this: hosts and approved versions are fixed here.
 *
 * A third kind of build is for runs on one machine (`hasStandIn`): relay and
 * server are on 127.0.0.1 and the server's proof is a stand-in (standin.ts).
 * Neither a staging nor a production address can make one.
 *
 * vite.config.ts imports this file too, so it imports types only.
 */
import type { ConnectProfile, ConnectTarget, Result, VerifyError } from "./types";

// Declared here too: vite.config.ts is type-checked without src/env.d.ts.
declare const __CONNECT_STANDIN__: string;
declare const __CONNECT_ACCOUNT__: string;

/** The assistants the page knows. The server says which one connects; no other name is shown. */
export const ASSISTANTS = { grok: "Grok", muse: "Muse" } as const;

/** The name for the server's id, or null for an id that is not on the list. */
export function assistantName(id: unknown): string | null {
  return typeof id === "string" && Object.hasOwn(ASSISTANTS, id) ? ASSISTANTS[id as keyof typeof ASSISTANTS] : null;
}

export const STAGING_SERVER_URL = "https://api-staging.totalreclaw.xyz";

/** Where the browser fetches Intel's collateral first. */
export const PCCS_ORIGIN = "https://pccs.phala.network";

export const STAGING_PROFILE: ConnectProfile = {
  env: "staging",
  enclaveHosts: ["enclave-staging.totalreclaw.xyz"],
  policy: {
    allowedTcb: ["UpToDate", "SWHardeningNeeded"],
    // Intel's tcbEvaluationDataNumber was 20 on 2026-09-27; older collateral is
    // refused. Raise when Intel publishes 21 or more.
    minTcbEvalNum: 20,
    pccs: "phala-then-proxy",
  },
  // Empty until a staging server exists: with no entry the page sends nothing.
  // The first entry must carry the app id.
  approved: [],
  // Test vaults only, by smart account address. Empty until they exist.
  ownerKeyAccounts: [],
  accountImplementation: null,
  // The staging DataEdge (CLAUDE.md); the local runs use its address too.
  dataContract: "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6",
  chainId: 100,
};

export function mayReceiveOwnerKey(allowed: readonly string[] | null, smartAccount: string): boolean {
  if (allowed === null) return true;
  const account = smartAccount.toLowerCase();
  return allowed.some((entry) => entry.toLowerCase() === account);
}

const trimmed = (url: string | undefined): string => (url ?? "").replace(/\/+$/, "");

/** True for the build that contains the page. */
export function hasConnectPage(serverUrl: string | undefined): boolean {
  return trimmed(serverUrl) === STAGING_SERVER_URL;
}

const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/;
const LOOPBACK_HOST_RE = /^127\.0\.0\.1:\d{1,5}$/;

/** True for a local build: the relay and the server are both on this machine. */
export function hasStandIn(serverUrl: string | undefined, standInHost: string | undefined): boolean {
  return LOOPBACK_URL_RE.test(serverUrl ?? "") && LOOPBACK_HOST_RE.test(standInHost ?? "");
}

/** The account code a local build gives to server keys; "" without one. */
export function standInAccount(standIn: string, address: string | undefined): string {
  return standIn !== "" && /^0x[0-9a-fA-F]{40}$/.test(address ?? "") ? address! : "";
}

export function connectProfileFor(serverUrl: string | undefined): ConnectProfile | null {
  // No list of accounts: a local run uses made-up vaults and new ones.
  if (__CONNECT_STANDIN__) {
    return {
      ...STAGING_PROFILE,
      env: "local",
      enclaveHosts: [__CONNECT_STANDIN__],
      ownerKeyAccounts: null,
      accountImplementation: __CONNECT_ACCOUNT__ || null,
    };
  }
  return hasConnectPage(serverUrl) ? STAGING_PROFILE : null;
}

const CS_RE = /^[A-Za-z0-9_-]{22,64}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Parse `#cs=<id>&host=<host>`. Refuses a missing, doubled or odd value and an unlisted host. */
export function parseConnectFragment(hash: string, profile: ConnectProfile): Result<ConnectTarget, VerifyError> {
  const refused = (error: VerifyError) => ({ ok: false as const, error });
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const csAll = params.getAll("cs");
  const hostAll = params.getAll("host");
  if (csAll.length !== 1 || hostAll.length !== 1) return refused({ code: "bad-link" });
  const cs = csAll[0];
  const host = hostAll[0].toLowerCase();
  const namesAHost = HOST_RE.test(host) || (__CONNECT_STANDIN__ !== "" && host === __CONNECT_STANDIN__);
  if (!CS_RE.test(cs) || !namesAHost) return refused({ code: "bad-link" });
  if (!profile.enclaveHosts.includes(host)) return refused({ code: "host-not-allowed", detail: host });
  return { ok: true, value: { cs, host } };
}

export function enclaveBaseUrl(target: ConnectTarget): string {
  // The local server has no certificate.
  if (__CONNECT_STANDIN__ !== "" && target.host === __CONNECT_STANDIN__) return `http://${target.host}`;
  return `https://${target.host}`;
}
