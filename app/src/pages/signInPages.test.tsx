// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { SignInError, signIn, resetSignInMemory } from "../lib/auth/signIn";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const crypto = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("../contexts/CryptoContext", () => ({ useCrypto: () => crypto.value }));
vi.mock("../hooks/useVault", () => ({ useVault: () => ({ data: { items: [] } }) }));
vi.mock("../components/AppHeader", () => ({ AppHeader: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));
const { SettingsPage } = await import("./SettingsPage");
const { UnlockPage } = await import("./UnlockPage");

let root: Root;
let host: HTMLDivElement;
const signOutEverywhere = vi.fn();
const unlock = vi.fn();
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const show = (page: React.ReactNode, value: Record<string, unknown>) => {
  crypto.value = { signOutEverywhere, unlock, forgetDevice: vi.fn(), unlockWithPhrase: vi.fn(), ...value };
  return act(async () => root.render(<MemoryRouter>{page}</MemoryRouter>));
};

/** A real failed sign-in, which starts the short wait. */
const failedSignIn = async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  await signIn({ serverUrl: "https://relay.example.test", smartAccount: "0x" + "11".repeat(20), sign: () => "" });
};

beforeEach(() => {
  resetSignInMemory();
  signOutEverywhere.mockReset().mockResolvedValue(undefined);
  unlock.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("the locked screen", () => {
  const why = "Your session was ended. Unlock your vault to sign in again.";

  it.each(["locked", "no-vault"])("says why the session ended (%s)", async (status) => {
    await show(<UnlockPage />, { status, endedReason: why });
    expect(text()).toContain(why);
  });

  it("says nothing after a Lock", async () => {
    await show(<UnlockPage />, { status: "locked", endedReason: null });
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("shows why a sign-in was refused, not a passkey problem", async () => {
    unlock.mockRejectedValue(new SignInError("rate_limited", "Too many sign-ins. Try again in 5 minutes."));
    await show(<UnlockPage />, { status: "locked", endedReason: null });
    await act(async () => button("Unlock with passkey")!.click());
    expect(text()).toContain("Too many sign-ins. Try again in 5 minutes.");
  });
});

describe("right after a failed sign-in", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("the passkey button counts the wait down, and then works again", async () => {
    vi.useFakeTimers();
    unlock.mockImplementation(failedSignIn);
    await show(<UnlockPage />, { status: "locked", endedReason: null });
    await act(async () => button("Unlock with passkey")!.click());
    expect(button("Try again in 1 second")!.disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(button("Unlock with passkey")!.disabled).toBe(false);
    // The second failure in a row waits two seconds.
    await act(async () => button("Unlock with passkey")!.click());
    expect(button("Try again in 2 seconds")!.disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(button("Try again in 1 second")!.disabled).toBe(true);
  });

  it("the recovery phrase button waits too", async () => {
    vi.useFakeTimers();
    await failedSignIn().catch(() => {});
    await show(<UnlockPage />, { status: "locked", endedReason: null });
    await act(async () => button("Use recovery phrase instead")!.click());
    expect(button("Try again in 1 second")!.disabled).toBe(true);
  });
});

describe("Sign out everywhere", () => {
  const signedIn = { keys: { signIn: {} }, smartAccount: "0xabc", chainId: 100 };

  it("says what it does, and does it", async () => {
    await show(<SettingsPage />, signedIn);
    expect(text()).toContain(
      "This ends every open session. It does not disconnect a device that holds your keys: that device signs in again.",
    );
    await act(async () => button("Sign out everywhere")!.click());
    expect(signOutEverywhere).toHaveBeenCalledTimes(1);
  });

  it("is not offered on a relay without sign-in", async () => {
    await show(<SettingsPage />, { ...signedIn, keys: {} });
    expect(button("Sign out everywhere")).toBeUndefined();
  });

  it("says when it did not work", async () => {
    signOutEverywhere.mockRejectedValue(new SignInError("unreachable", "We can’t reach TotalReclaw right now."));
    await show(<SettingsPage />, signedIn);
    await act(async () => button("Sign out everywhere")!.click());
    expect(text()).toContain("Couldn’t sign out everywhere. We can’t reach TotalReclaw right now.");
    expect(button("Sign out everywhere")!.disabled).toBe(false);
  });
});
