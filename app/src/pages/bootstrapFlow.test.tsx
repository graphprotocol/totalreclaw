// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { PrfUnsupportedError } from "../lib/auth/passkey";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const B = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const bootstrap = vi.fn();
const generatePhrase = vi.fn();
const unlockWithPhrase = vi.fn();
vi.mock("../contexts/CryptoContext", () => ({ useCrypto: () => ({ bootstrap, generatePhrase, status: "no-vault", unlock: vi.fn(), unlockWithPhrase }) }));
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => "ok",
}));

const { BootstrapPage, START_OVER_NEW_PHRASE_CONFIRM, START_OVER_IMPORTED_CONFIRM } = await import("./BootstrapPage");

let root: Root;
let host: HTMLDivElement;
const text = () => host.textContent ?? "";
const button = (label: string) => {
  const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no button "${label}" in: ${text()}`);
  return b;
};
const click = (label: string) => act(async () => button(label).click());
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
async function fillCheck(wrong = false) {
  const words = B.split(" ");
  for (const label of host.querySelectorAll("label")) {
    const n = Number(label.textContent!.match(/#(\d+)/)![1]);
    await type(label.querySelector("input")!, wrong ? "zoo" : words[n - 1]);
  }
}
async function toCheck() {
  await click("Create a new vault");
  await click("I’ve written it down");
}
async function importPhrase() {
  await click("I have a recovery phrase");
  await type(host.querySelector("textarea")!, `  ${A.toUpperCase()} `);
  await click("Restore vault");
}

beforeEach(async () => {
  bootstrap.mockReset().mockResolvedValue(undefined);
  generatePhrase.mockReset().mockReturnValueOnce(B).mockReturnValue(A);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><BootstrapPage /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("three-word gate", () => {
  it("Continue is disabled, and does nothing, until every word is right", async () => {
    await toCheck();
    expect(host.querySelectorAll("label")).toHaveLength(3);
    expect(button("Continue").disabled).toBe(true);
    await fillCheck(true);
    expect(button("Continue").disabled).toBe(true);
    await fillCheck();
    const inputs = host.querySelectorAll("input");
    await type(inputs[2], "zoo"); // two of three is not enough
    expect(button("Continue").disabled).toBe(true);
    await click("Continue");
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("Continue passes exactly the confirmed phrase, and nothing else", async () => {
    await toCheck();
    await fillCheck();
    await click("Continue");
    expect(bootstrap.mock.calls).toEqual([[{ mnemonic: B }]]);
  });
});

describe("a failed setup keeps the phrase", () => {
  for (const [name, error, retry] of [
    ["cancelled prompt", new Error("Passkey unlock was cancelled."), "Try again"],
    ["relay down", new Error("register failed"), "Try again"],
    ["passkey without PRF", new PrfUnsupportedError(), "Try a different passkey"],
  ] as const) {
    it(`${name}: retry uses the identical new phrase, twice`, async () => {
      bootstrap.mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      await toCheck();
      await fillCheck();
      await click("Continue");
      await click(retry);
      await click(retry);
      expect(bootstrap.mock.calls).toEqual([[{ mnemonic: B }], [{ mnemonic: B }], [{ mnemonic: B }]]);
      expect(generatePhrase).toHaveBeenCalledTimes(1);
    });

    it(`${name}: retry uses the identical imported phrase`, async () => {
      bootstrap.mockRejectedValueOnce(error);
      await importPhrase();
      await click(retry);
      expect(bootstrap.mock.calls).toEqual([[{ mnemonic: A }], [{ mnemonic: A }]]);
    });
  }

  it("offers no create button, only retry and start over", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    await toCheck();
    await fillCheck();
    await click("Continue");
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Try again", "Start over"]);
  });

  it("a declined start over keeps the phrase", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    const confirmFn = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmFn);
    await toCheck();
    await fillCheck();
    await click("Continue");
    await click("Start over");
    expect(confirmFn).toHaveBeenCalledWith(START_OVER_NEW_PHRASE_CONFIRM);
    await click("Try again");
    expect(bootstrap).toHaveBeenLastCalledWith({ mnemonic: B });
  });

  it("a confirmed start over discards it, and says the written phrase was not used", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    vi.stubGlobal("confirm", () => true);
    await toCheck();
    await fillCheck();
    await click("Continue");
    await click("Start over");
    expect(text()).toContain("Create a new vault");
    expect(START_OVER_NEW_PHRASE_CONFIRM).toMatch(/was not used/);
    await click("I have a recovery phrase");
    expect(host.querySelector("textarea")!.value).toBe("");
  });

  it("an imported phrase is never called a throwaway", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    const confirmFn = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmFn);
    await importPhrase();
    await click("Start over");
    expect(confirmFn).toHaveBeenCalledWith(START_OVER_IMPORTED_CONFIRM);
    expect(START_OVER_IMPORTED_CONFIRM).toMatch(/keep your written copy/);
  });

  it("a confirmed start over clears the typed phrase from the form", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    vi.stubGlobal("confirm", () => true);
    await importPhrase();
    await click("Start over");
    await click("I have a recovery phrase");
    expect(host.querySelector("textarea")!.value).toBe("");
  });
});

describe("phrase recovery on a device with no vault", () => {
  it("a failed attempt keeps the typed phrase, and retry sends the identical one", async () => {
    const { UnlockPage } = await import("./UnlockPage");
    unlockWithPhrase.mockReset().mockRejectedValueOnce(new Error("Passkey enrolment was cancelled."));
    await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
    await click("I already have one");
    await type(host.querySelector("textarea")!, A);
    await click("Restore & enrol passkey");
    expect(host.querySelector("textarea")!.value).toBe(A);
    await click("Restore & enrol passkey");
    expect(unlockWithPhrase.mock.calls).toEqual([[A, { reEnrol: true }], [A, { reEnrol: true }]]);
  });

  it("offers the phrase as the only way in", async () => {
    const { UnlockPage } = await import("./UnlockPage");
    await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
    await click("I already have one");
    expect(text()).not.toMatch(/Recover with passkey|backup/i);
    expect(host.querySelectorAll("input")).toHaveLength(0);
  });
});
