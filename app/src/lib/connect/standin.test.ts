import { describe, it, expect } from "vitest";
import { x25519 } from "@noble/curves/ed25519";
import { expectedReportData, settingsReportData } from "./attestation";
import { concatBytes, toHex } from "./bytes";
import { hasStandIn } from "./config";
import { verifyStandIn, verifyStandInQuote } from "./standin";
import { buildMockEnclave, MOCK_CS, MOCK_ENCLAVE_SECRET, MOCK_NONCE } from "./mock-enclave.test-util";

describe("which builds take the stand-in proof", () => {
  const HOST = "127.0.0.1:18080";

  it("only one whose relay and server are both on this machine", () => {
    expect(hasStandIn("http://127.0.0.1:8081", HOST)).toBe(true);
    expect(hasStandIn("http://127.0.0.1:8081/", HOST)).toBe(true);
  });

  it.each([
    ["https://api.totalreclaw.xyz", HOST],
    ["https://api-staging.totalreclaw.xyz", HOST],
    [undefined, HOST],
    ["http://127.0.0.1.example.com:8081", HOST],
    ["http://127.0.0.1:8081@example.com", HOST],
    ["http://127.0.0.1:8081/path", HOST],
    ["http://127.0.0.1:8081", undefined],
    ["http://127.0.0.1:8081", ""],
    ["http://127.0.0.1:8081", "enclave-staging.totalreclaw.xyz"],
    ["http://127.0.0.1:8081", "127.0.0.1.example.com:18080"],
    ["http://127.0.0.1:8081", "127.0.0.1:18080/x"],
    ["http://127.0.0.1:8081", "127.0.0.1:18080@example.com"],
  ])("not relay %s with server %s", (relay, host) => {
    expect(hasStandIn(relay, host)).toBe(false);
  });
});

describe("verifyStandIn", () => {
  const ephPub = x25519.getPublicKey(MOCK_ENCLAVE_SECRET);
  const dev = (data: Uint8Array, prefix = "tr-dev-quote") => toHex(concatBytes(new TextEncoder().encode(prefix), data));
  const att = (quote: string) => ({ ...buildMockEnclave().att, quote, event_log: "[]" });
  const good = dev(expectedReportData(MOCK_CS, ephPub, "grok", MOCK_NONCE));
  const expect_ = { id: MOCK_CS, nonce: MOCK_NONCE };

  it("accepts the local server's quote over this session, key and assistant", () => {
    expect(verifyStandIn(att(good), expect_).ok).toBe(true);
  });

  it.each([
    ["another assistant", { ...att(good), assistant: "muse" }],
    ["another key", { ...att(good), eph_pub: Buffer.alloc(32, 9).toString("base64url") }],
    ["another session", att(dev(expectedReportData("b3RoZXJzZXNzaW9uaWQwMDAw", ephPub, "grok", MOCK_NONCE)))],
    ["another quote", att(dev(expectedReportData(MOCK_CS, ephPub, "grok", MOCK_NONCE), "tr-xyz-quote"))],
    ["extra bytes", att(good + "00")],
  ])("refuses %s", (_name, response) => {
    expect(verifyStandIn(response, expect_)).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });
});

describe("verifyStandInQuote", () => {
  const ephPub = x25519.getPublicKey(MOCK_ENCLAVE_SECRET);
  const want = settingsReportData(ephPub, MOCK_NONCE);
  const att = buildMockEnclave().att;
  const quote = (data: Uint8Array) => toHex(concatBytes(new TextEncoder().encode("tr-dev-quote"), data));

  it("accepts only the local server's quote over exactly this report_data", () => {
    expect(verifyStandInQuote({ ...att, quote: quote(want) }, want).ok).toBe(true);
    const other = settingsReportData(ephPub, new Uint8Array(32));
    expect(verifyStandInQuote({ ...att, quote: quote(other) }, want)).toEqual({ ok: false, error: { code: "report-data-mismatch" } });
  });
});
