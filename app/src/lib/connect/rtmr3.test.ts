/**
 * RTMR3 replay against a REAL dstack GetQuote response
 * (__fixtures__/dstack-getquote-tdx-lite.json, from Dstack-TEE/dstack
 * verifier fixtures).
 */
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { sha384 } from "@noble/hashes/sha512";
import fixture from "./__fixtures__/dstack-getquote-tdx-lite.json";
import {
  parseEventLog,
  replayRtmr3,
  runtimeEventCanonicalV2,
  runtimeEventPreimageV1,
  DSTACK_RUNTIME_EVENT_TYPE,
} from "./rtmr3";
import { toHex } from "./bytes";
import type { TdxEvent } from "./types";

const require = createRequire(import.meta.url);
const dcap = require("@phala/dcap-qvl") as typeof import("@phala/dcap-qvl");

function quoteRtmr3(): string {
  const q = dcap.Quote.parse(new Uint8Array(Buffer.from(fixture.quote, "hex")));
  const td = q.report.asTd10();
  if (!td) throw new Error("fixture is not a TD10 quote");
  return Buffer.from(td.rtMr3).toString("hex");
}

function events(): TdxEvent[] {
  const r = parseEventLog(fixture.event_log);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
}

function v1Event(name: string, payloadHex: string): TdxEvent {
  const payload = new Uint8Array(Buffer.from(payloadHex, "hex"));
  return {
    imr: 3,
    event_type: DSTACK_RUNTIME_EVENT_TYPE,
    digest: toHex(sha384(runtimeEventPreimageV1(name, payload))),
    event: name,
    event_payload: payloadHex,
  };
}

describe("replayRtmr3 — real dstack event log", () => {
  it("replays to the quote's RTMR3 exactly", () => {
    const r = replayRtmr3(events());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(toHex(r.value.rtmr3)).toBe(quoteRtmr3());
    expect(toHex(r.value.rtmr3)).toBe(
      "b49119652a84beeee90c614992c1f67461b17edac4a4f6034c72b147c51fae66920eb2d23e8d40287fcebf5ac2a263e8",
    );
  });

  it("captures app-id, compose-hash and key-provider from before system-ready", () => {
    const r = replayRtmr3(events());
    if (!r.ok) throw new Error("replay failed");
    expect(toHex(r.value.events.get("compose-hash")!)).toBe(
      "60618cd0c23d15d921b788b8fc3a0d024ac72295185da3ba41d5a065bc7aa833",
    );
    expect(toHex(r.value.events.get("app-id")!)).toBe("60618cd0c23d15d921b788b8fc3a0d024ac72295");
    expect(new TextDecoder().decode(r.value.events.get("key-provider")!)).toBe('{"name":"none","id":""}');
  });

  it("rejects a log whose compose-hash payload was swapped (digest recomputed, not trusted)", () => {
    const evs = events();
    const i = evs.findIndex((e) => e.event === "compose-hash");
    evs[i] = { ...evs[i], event_payload: "00".repeat(32) };
    const r = replayRtmr3(evs);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("event-log-invalid");
  });

  it("detects a forged event whose advertised digest was also recomputed (RTMR3 no longer matches)", () => {
    const evs = events();
    const i = evs.findIndex((e) => e.event === "compose-hash");
    evs[i] = v1Event("compose-hash", "11".repeat(32));
    const r = replayRtmr3(evs);
    expect(r.ok).toBe(true);
    if (r.ok) expect(toHex(r.value.rtmr3)).not.toBe(quoteRtmr3());
  });
});

describe("replayRtmr3 — capture rules", () => {
  it("captures storage-encrypted from before system-ready only", () => {
    const r = replayRtmr3([v1Event("storage-encrypted", "31"), v1Event("system-ready", ""), v1Event("storage-encrypted", "30")]);
    expect(r.ok && toHex(r.value.events.get("storage-encrypted")!)).toBe("31");
    expect(
      replayRtmr3([v1Event("storage-encrypted", "31"), v1Event("storage-encrypted", "31"), v1Event("system-ready", "")]).ok,
    ).toBe(false);
  });

  it("ignores capture-named events after system-ready (application-controlled)", () => {
    const evs = [
      v1Event("compose-hash", "aa".repeat(32)),
      v1Event("system-ready", ""),
      v1Event("compose-hash", "bb".repeat(32)),
    ];
    const r = replayRtmr3(evs);
    expect(r.ok).toBe(true);
    if (r.ok) expect(toHex(r.value.events.get("compose-hash")!)).toBe("aa".repeat(32));
  });

  it("rejects a duplicate compose-hash before system-ready", () => {
    const r = replayRtmr3([v1Event("compose-hash", "aa".repeat(32)), v1Event("compose-hash", "bb".repeat(32))]);
    expect(r).toEqual({ ok: false, error: { code: "event-log-invalid", detail: "duplicate compose-hash event" } });
  });

  it("skips events of other IMRs", () => {
    const withImr0: TdxEvent = { ...v1Event("app-id", "01"), imr: 0 };
    const boot = [v1Event("compose-hash", "aa".repeat(32)), v1Event("system-ready", "")];
    const a = replayRtmr3(boot);
    const b = replayRtmr3([withImr0, ...boot]);
    expect(a.ok && b.ok && toHex(a.value.rtmr3) === toHex(b.value.rtmr3)).toBe(true);
  });

  it("builds the V2 (JCS) pre-image exactly like dstack", () => {
    expect(runtimeEventCanonicalV2("compose-hash", new Uint8Array([0xab, 0xcd]))).toBe(
      '{"name":"compose-hash","payload":"abcd","type":134217729}',
    );
  });

  it("accepts a V2 event whose digest is the SHA-384 of its canonical JSON", () => {
    const payload = new Uint8Array([0xab, 0xcd]);
    const canonical = runtimeEventCanonicalV2("compose-hash", payload);
    const e: TdxEvent = {
      imr: 3,
      event_type: DSTACK_RUNTIME_EVENT_TYPE,
      digest: toHex(sha384(new TextEncoder().encode(canonical))),
      event: "compose-hash",
      event_payload: "abcd",
      version: 2,
      preimage: toHex(new TextEncoder().encode(canonical)),
    };
    expect(replayRtmr3([e, v1Event("system-ready", "")]).ok).toBe(true);
    expect(replayRtmr3([{ ...e, preimage: "00" }, v1Event("system-ready", "")]).ok).toBe(false);
  });
});

describe("replayRtmr3 — the shape of the log", () => {
  const boot = [v1Event("compose-hash", "aa".repeat(32)), v1Event("system-ready", "")];
  const forged = v1Event("compose-hash", "bb".repeat(32));

  it("refuses an event of another type in the register", () => {
    const hidden = boot.map((e) => ({ ...e, event_type: 0 }));
    const r = replayRtmr3([...hidden, forged]);
    expect(r).toMatchObject({ ok: false, error: { code: "event-log-invalid" } });
  });

  it("refuses a log without system-ready", () => {
    expect(replayRtmr3([forged])).toMatchObject({ ok: false, error: { code: "event-log-invalid" } });
    expect(replayRtmr3([])).toMatchObject({ ok: false });
  });

  it("refuses an event name with a colon, the separator", () => {
    const r = replayRtmr3([v1Event("compose-hash:x", "aa"), v1Event("system-ready", "")]);
    expect(r).toMatchObject({ ok: false, error: { code: "event-log-invalid" } });
  });
});

describe("parseEventLog", () => {
  it.each([
    ["not JSON", "{"],
    ["not an array", "{}"],
    ["bad imr", JSON.stringify([{ imr: 9, event_type: 1, digest: "", event: "", event_payload: "" }])],
    ["unknown version", JSON.stringify([{ imr: 3, event_type: 1, digest: "", event: "", event_payload: "", version: 3 }])],
  ])("rejects %s", (_n, json) => {
    const r = parseEventLog(json);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("event-log-invalid");
  });
});
