import { describe, it, expect } from "vitest";
import {
  assistantName,
  ASSISTANTS,
  connectProfileFor,
  enclaveBaseUrl,
  hasConnectPage,
  mayReceiveOwnerKey,
  parseConnectFragment,
  standInAccount,
  STAGING_PROFILE,
} from "./config";

const CS = "Q0FGRUNBRkVDQUZFQ0FGRQ"; // 22 chars = 16 bytes base64url
const HOST = "enclave-staging.totalreclaw.xyz";

describe("which builds have the page", () => {
  it("only the staging build", () => {
    for (const url of ["https://api-staging.totalreclaw.xyz", "https://api-staging.totalreclaw.xyz/"]) {
      expect(hasConnectPage(url)).toBe(true);
      expect(connectProfileFor(url)).toBe(STAGING_PROFILE);
    }
  });

  it.each([["https://api.totalreclaw.xyz"], ["http://localhost:8080"], [""], [undefined]])("not for %s", (url) => {
    expect(hasConnectPage(url)).toBe(false);
    expect(connectProfileFor(url)).toBeNull();
  });
});

describe("the staging profile", () => {
  it("has no approved version yet, so nothing can be sent", () => {
    expect(STAGING_PROFILE.approved).toEqual([]);
    expect(STAGING_PROFILE.policy.allowedTcb).toEqual(["UpToDate", "SWHardeningNeeded"]);
    expect(STAGING_PROFILE.chainId).toBe(100);
  });

  it("knows the assistants by a list of its own", () => {
    expect(ASSISTANTS).toEqual({ grok: "Grok", muse: "Muse" });
    expect(assistantName("muse")).toBe("Muse");
    for (const other of ["Grok", "claude", "toString", "__proto__", "", 5, undefined]) {
      expect(assistantName(other)).toBeNull();
    }
  });
});

describe("the accounts that may send their owner key", () => {
  it("are the listed ones, in any casing; without a list, all", () => {
    expect(mayReceiveOwnerKey(["0xAbCd"], "0xabcd")).toBe(true);
    expect(mayReceiveOwnerKey(["0xabcd"], "0x1234")).toBe(false);
    expect(mayReceiveOwnerKey([], "0x1234")).toBe(false);
    expect(mayReceiveOwnerKey(null, "0x1234")).toBe(true);
  });
});

describe("parseConnectFragment", () => {
  it("accepts the server's link", () => {
    const r = parseConnectFragment(`#cs=${CS}&host=${HOST}`, STAGING_PROFILE);
    expect(r).toEqual({ ok: true, value: { cs: CS, host: HOST } });
    expect(enclaveBaseUrl({ cs: CS, host: HOST })).toBe(`https://${HOST}`);
  });

  it("lower-cases the host", () => {
    const r = parseConnectFragment(`cs=${CS}&host=${HOST.toUpperCase()}`, STAGING_PROFILE);
    expect(r.ok && r.value.host).toBe(HOST);
  });

  it.each([
    ["missing cs", `#host=${HOST}`],
    ["missing host", `#cs=${CS}`],
    ["short cs", `#cs=abc&host=${HOST}`],
    ["cs with bad characters", `#cs=${CS.slice(0, 21)}!&host=${HOST}`],
    ["doubled cs", `#cs=${CS}&cs=${CS}&host=${HOST}`],
    ["host with a port", `#cs=${CS}&host=${HOST}:444`],
    ["host with a path", `#cs=${CS}&host=${HOST}/x`],
    ["nothing", ""],
  ])("refuses %s", (_name, hash) => {
    expect(parseConnectFragment(hash, STAGING_PROFILE)).toEqual({ ok: false, error: { code: "bad-link" } });
  });

  it.each([["enclave.evil.example"], ["enclave.totalreclaw.xyz"]])("refuses the unlisted host %s", (host) => {
    const r = parseConnectFragment(`#cs=${CS}&host=${host}`, STAGING_PROFILE);
    expect(r).toEqual({ ok: false, error: { code: "host-not-allowed", detail: host } });
  });
});

describe("the account code of a local build", () => {
  const ADDRESS = `0x${"aB".repeat(20)}`;

  it("is taken with a stand-in server only", () => {
    expect(standInAccount("127.0.0.1:8090", ADDRESS)).toBe(ADDRESS);
    expect(standInAccount("", ADDRESS)).toBe("");
  });

  it.each([undefined, "", "0x12", "aa".repeat(20), `${ADDRESS}00`])("is nothing for %j", (value) => {
    expect(standInAccount("127.0.0.1:8090", value)).toBe("");
  });

  it("is not in the staging build", () => {
    expect(STAGING_PROFILE.accountImplementation).toBeNull();
  });
});
