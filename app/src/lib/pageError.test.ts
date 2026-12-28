import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PageError, ServiceError, shownText } from "./pageError";
import { getAccount, registerSession, exportAllFacts } from "./api";
import { bundlerRpc } from "./bundler";
import { deriveSessionKeys } from "./crypto";
import { NotConfirmed, relayRefusal, writeFailure } from "./relay";
import { mapUnlockError } from "./errorTaxonomy";
import { SignInError } from "./auth/signIn";
import { OtherVaultOnDeviceError } from "./vault/idb";
import type { SessionKeys } from "./types";

const RAW = "upstream said: stack trace at 10.0.0.7";
const KEYS: SessionKeys = {
  bearer: "ab".repeat(32),
  encryptionKey: new Uint8Array(32),
  eoaAddress: "0x" + "22".repeat(20),
  walletAddress: "0x" + "11".repeat(20),
  chainId: 100,
};
const sentence = (code: string) =>
  `Something went wrong. Try again in a moment. If it keeps happening, please tell us and give this code: ${code}.`;

const fetchMock = vi.fn<typeof fetch>();
let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (status: number, body: string) => fetchMock.mockImplementation(async () => new Response(body, { status }));
const failure = (request: Promise<unknown>) =>
  request.then(
    () => {
      throw new Error("expected a failure");
    },
    (e: unknown) => e as Error,
  );

describe("a request that fails shows our sentence and a code", () => {
  it.each([
    ["E1", "the account", () => getAccount(KEYS), 500, RAW],
    ["E2", "the memories", () => exportAllFacts(KEYS), 500, RAW],
    ["E2", "the memories, an error list", () => exportAllFacts(KEYS), 200, JSON.stringify({ errors: [{ message: RAW }] })],
    ["E3", "the registration", () => registerSession({ authKey: new Uint8Array(32) }), 500, RAW],
    ["E4", "the account address", () => deriveSessionKeys("abandon ".repeat(11) + "about", "https://r.test"), 500, RAW],
    ["E4", "no account address", () => deriveSessionKeys("abandon ".repeat(11) + "about", "https://r.test"), 200, JSON.stringify({ note: RAW })],
    ["E5", "a change", () => bundlerRpc(KEYS, "eth_chainId", []), 500, RAW],
    ["E5", "a change, refused inside", () => bundlerRpc(KEYS, "eth_chainId", []), 200, JSON.stringify({ error: { message: RAW } })],
  ] as const)("%s: %s", async (code, _what, request, status, body) => {
    answer(status, body);
    const error = await failure(request());
    expect(error).toBeInstanceOf(ServiceError);
    expect(shownText(error)).toBe(sentence(code));
    // What the service said is in the console, for us.
    expect(logged.mock.calls.join()).toContain(code);
    if (body.includes(RAW) && !_what.startsWith("no account")) expect(logged.mock.calls.join()).toContain("upstream said");
  });

  it("says plainly that the month's limit is reached", async () => {
    answer(403, JSON.stringify({ error: "quota_exceeded", message: RAW }));
    expect(shownText(await failure(bundlerRpc(KEYS, "pm_sponsorUserOperation", [])))).toBe(
      "Nothing was changed: you have reached this month’s limit of your plan.",
    );
  });

  it.each([
    [429, { error_code: "rate_limited" }],
    [503, { error: "rate_limited" }],
  ])("says plainly that there are too many requests (%i)", (status, body) => {
    expect(relayRefusal("bundler", status, JSON.stringify(body))?.message).toBe(
      "Too many requests just now. Try again in a few minutes.",
    );
  });
});

describe("what a page shows for any error", () => {
  it.each([
    new PageError("Our own sentence."),
    new NotConfirmed("The delete is not confirmed yet."),
    new SignInError("unreachable", "We can’t reach TotalReclaw right now."),
    new OtherVaultOnDeviceError(),
  ])("our own sentences as they are: %s", (error) => {
    expect(shownText(error)).toBe(error.message);
  });

  it.each(["Failed to fetch", "NetworkError when attempting to fetch resource.", "Load failed"])(
    "a lost network: %s",
    (text) => {
      expect(shownText(new TypeError(text))).toBe("We can’t reach TotalReclaw right now.");
    },
  );

  it("a cancelled passkey step", () => {
    const error = new DOMException("The operation either timed out or was not allowed. See: https://w3.org/x", "NotAllowedError");
    expect(shownText(error)).toBe("The passkey step was cancelled.");
  });

  it.each([new Error(RAW), new TypeError("x is undefined"), new DOMException(RAW, "QuotaExceededError"), RAW])(
    "anything else: a code, and no text of the browser or of anyone: %s",
    (error) => {
      expect(shownText(error)).toBe(sentence("E9"));
      expect(logged.mock.calls.join()).toContain("E9");
    },
  );

  it("logs one error once, however often a page asks", () => {
    const error = new Error(RAW);
    shownText(error);
    shownText(error);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("the banner of a failed change and the unlock page use the same sentence", async () => {
    answer(500, RAW);
    const error = await failure(getAccount(KEYS));
    expect(writeFailure("Couldn’t forget that memory", error)).toBe(`Couldn’t forget that memory: ${sentence("E1")}`);
    expect(mapUnlockError(error).message).toBe(sentence("E1"));
  });
});
