/**
 * The cases that every client shares (tests/parity/fixtures/login-session-v1.json),
 * as far as they fit a browser app. It holds the owner key only during a passkey
 * or phrase step: it signs in there, and a token that is no longer taken locks
 * the vault instead of starting a second sign-in.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { signIn, signLogin, signInWait, resetSignInMemory, endSession, onSessionEnded, SignInError } from "./signIn";
import { getAccount } from "../api";
import { SESSION_ENDED_COPY } from "../recoveryStatusCopy";
import type { SessionKeys } from "../types";

interface Answer {
  status?: number;
  body?: Record<string, unknown>;
  network_error?: boolean;
}
interface Step {
  after_seconds: number;
  relay: { challenge?: Answer[]; login?: Answer[]; call?: Answer[]; logout?: Answer[] };
  expect: {
    challenges?: number;
    logins?: number;
    mode?: "session" | "legacy" | "none";
    result?: "ok" | { error_code: string };
    text_contains?: string[];
    log_lines?: number;
  };
}
const { cases } = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../tests/parity/fixtures/login-session-v1.json"), "utf8"),
) as { cases: { name: string; steps: Step[] }[] };
const steps = (name: string) => cases.find((c) => c.name === name)!.steps;

/** Run the steps that are a passkey or phrase step: one sign-in each. */
const SIGN_IN: Record<string, number> = {
  "the first call signs in, the next one reuses the token": 1,
  "no login route: today's sign-in, asked again after an hour": 1,
  "a challenge for another host is not signed: today's sign-in, one log line, asked again after an hour": 1,
  "challenge_invalid: a new challenge, one more try": 1,
  "challenge_invalid twice is the answer": 1,
  "bad_signature: no retry, no fallback, nothing is sent with the auth key": 3,
  "smart_account_mismatch: no retry, no fallback, nothing is sent with the auth key": 3,
  "smart_account_mismatch without `expected`: no retry, no fallback, nothing is sent with the auth key": 3,
  "429 at login: wait for retry_after from the body": 3,
  "429 on the challenge waits the same way": 2,
  "a 500 on the challenge: no fallback, and no new try for a moment": 3,
  "no network: no fallback, and no new try for a moment": 3,
  "503 at login counts like an unreachable service: no wait, no second try at once": 2,
};

/** The last step is a request that the relay refuses, with a session or the auth key. */
const REQUEST: Record<string, { signedIn: boolean; locks?: keyof typeof SESSION_ENDED_COPY }> = {
  // The web app also locks once, so that the next unlock asks for the sign-in again.
  "the auth key is no longer taken: the user is told to update, no repeat": { signedIn: false, locks: "ended" },
  "token_expired: one login, one repeat": { signedIn: true, locks: "expired" },
  "token_revoked: one login, one repeat": { signedIn: true, locks: "ended" },
  "token_unknown: one login, one repeat": { signedIn: true, locks: "ended" },
  "a 401 without a code, while signed in: drop the token, sign in, repeat once": { signedIn: true, locks: "ended" },
  "a token of the other environment: dropped at once, no repeat, no fallback; the next call signs in again": {
    signedIn: true,
    locks: "environment",
  },
  "a 403 on a write is not repeated by the sign-in and costs no login": { signedIn: true },
  "a 500 on a write is not repeated by the sign-in and costs no login": { signedIn: true },
  "a 429 on a write is not repeated by the sign-in and costs no login": { signedIn: true },
  "a 401 without a code on the auth key is the answer, as today": { signedIn: false },
  // The app has no owner key between passkey or phrase steps: it locks where the
  // other apps sign in at once, and the next unlock signs in.
  "the auth key stops being taken after a fallback: signed in at once, the request repeated once": {
    signedIn: false,
    locks: "ended",
  },
};

const SIGN_OUT = ["the end of the process signs out once", "a sign-out that fails is silent"];

/** Whole cases, or for a case in SIGN_IN its later steps, with the reason. */
const NO_HOUR = "later steps: every passkey or phrase step asks again, no hour is kept";
const NOT_IN_A_BROWSER: Record<string, string> = {
  "the first call signs in, the next one reuses the token": "later step: requests carry the session's token (api.test.ts)",
  "no login route: today's sign-in, asked again after an hour": NO_HOUR,
  "a challenge for another host is not signed: today's sign-in, one log line, asked again after an hour": NO_HOUR,
  "twenty calls at once make one login": "no call signs in: only a passkey or phrase step",
  "renewed early: not at 80 percent of the lifetime, but at 96 percent, sending the old token":
    "no owner key between prompts; a tab session ends after 8 hours, the token after 24",
  "an early renewal that fails leaves the old token in use": "no early renewal",
  "a second 401 in the same call is the answer, with no further login": "the first 401 locks",
  "a write refused for its token is repeated once": "the first 401 locks",
  "twenty calls on a dead token make one login and twenty repeats": "the first 401 locks",
  "a 401 without a code after the relay lost the login route: today's sign-in": "the lock, then the 404 case at unlock",
  "a core without the signing function: today's sign-in, no challenge, one log line": "the app has its own signer",
  "twenty calls at once on a relay without login ask for one challenge": "no call signs in",
  "nothing to sign out: no token was asked for": "signIn.flows.test.tsx: Lock without a session",
  "nothing to sign out on a relay without login": "signIn.flows.test.tsx: Lock without a session",
};

const RELAY = "https://relay.example.test";
const KEY = new Uint8Array(32).fill(1);
const fetchMock = vi.fn<typeof fetch>();
const sent = (route: string) => fetchMock.mock.calls.filter(([u]) => String(u).includes(route));

function serve(relay: Step["relay"]) {
  const queues = { challenge: [...(relay.challenge ?? [])], login: [...(relay.login ?? [])], call: [...(relay.call ?? [])], logout: [...(relay.logout ?? [])] };
  fetchMock.mockReset().mockImplementation(async (url) => {
    const path = String(url);
    const route = path.endsWith("/auth/challenge") ? "challenge" : path.endsWith("/auth/login") ? "login" : path.endsWith("/auth/logout") ? "logout" : "call";
    const answer = queues[route].shift();
    if (!answer) throw new Error(`no answer left for ${route}`);
    if (answer.network_error) throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
}

beforeEach(() => {
  resetSignInMemory();
  vi.useFakeTimers({ now: 0 });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("every shared case is run here or named as not fitting a browser", () => {
  const known = [...Object.keys(SIGN_IN), ...Object.keys(REQUEST), ...SIGN_OUT, ...Object.keys(NOT_IN_A_BROWSER)];
  // A name here that the table no longer has is harmless; a new case is not.
  expect(cases.map((c) => c.name).filter((n) => !known.includes(n))).toEqual([]);
});

it("every step that is left out has its reason", () => {
  const cut = Object.entries(SIGN_IN).filter(([name, count]) => steps(name).length > count);
  expect(cut.map(([name]) => name).filter((name) => !NOT_IN_A_BROWSER[name])).toEqual([]);
});

describe.each(Object.entries(SIGN_IN))("sign-in: %s", (name, count) => {
  it("behaves as the table says", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const step of steps(name).slice(0, count)) {
      vi.advanceTimersByTime(step.after_seconds * 1000);
      serve(step.relay);
      warn.mockClear();
      error.mockClear();
      const sign = () =>
        signIn({ serverUrl: RELAY, smartAccount: "0x" + "11".repeat(20), sign: (c) => signLogin(c, KEY, RELAY) });
      // While a 429 stands, the app does not even start the passkey step.
      const outcome = await (signInWait() ? Promise.reject(signInWait()) : sign()).then(
        (got) => got,
        (error: unknown) => error as SignInError,
      );
      const want = step.expect;
      if (want.result === "ok") {
        expect(outcome).toMatchObject({ kind: want.mode });
      } else {
        expect(outcome).toBeInstanceOf(SignInError);
        expect((outcome as SignInError).code).toBe(want.result!.error_code);
        // The service's name and an account address are for the console, not the page.
        const said = [(outcome as SignInError).message, ...warn.mock.calls, ...error.mock.calls].join(" ");
        for (const part of want.text_contains ?? []) expect(said).toContain(part);
      }
      expect(sent("/auth/challenge")).toHaveLength(want.challenges!);
      expect(sent("/auth/login")).toHaveLength(want.logins!);
      if (want.log_lines !== undefined) expect(warn).toHaveBeenCalledTimes(want.log_lines);
    }
  });
});

describe.each(Object.entries(REQUEST))("request: %s", (name, { signedIn, locks }) => {
  it("locks or passes the answer on, and sends the request once", async () => {
    const step = steps(name).find((s) => (s.relay.call?.[0]?.status ?? 0) >= 400)!;
    const keys: SessionKeys = {
      bearer: signedIn ? "tra_stg_T1" : "ab".repeat(32),
      ...(signedIn ? { signIn: { receivedAt: 0, expiresIn: 86400 } } : {}),
      encryptionKey: new Uint8Array(32),
      eoaAddress: "",
      walletAddress: "0x" + "11".repeat(20),
      chainId: 100,
    };
    const ended = vi.fn();
    const stop = onSessionEnded(ended);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serve({ call: [step.relay.call![0]] });
    const error = await getAccount(keys).then(
      () => null,
      (e: unknown) => e as Error,
    );
    stop();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    if (locks) {
      expect(ended).toHaveBeenCalledWith(keys.bearer, locks);
      // What the user reads is the request's error or the locked screen; the
      // environment is named in the console only.
      for (const part of step.expect.text_contains ?? []) {
        expect(`${error!.message} ${SESSION_ENDED_COPY[locks]} ${warn.mock.calls.join(" ")}`).toContain(part);
      }
    } else {
      expect(ended).not.toHaveBeenCalled();
      for (const part of step.expect.text_contains ?? []) expect(error!.message).toContain(part);
    }
  });
});

describe.each(SIGN_OUT)("sign-out: %s", (name) => {
  it("sends one sign-out and never fails", async () => {
    serve(steps(name).at(-1)!.relay);
    expect(() => endSession(RELAY, "tra_stg_T1")).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent("/auth/logout")).toHaveLength(1);
  });
});
