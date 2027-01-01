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
const forgetDevice = vi.fn();
vi.mock("../contexts/CryptoContext", () => ({ useCrypto: () => ({ bootstrap, generatePhrase, status: "no-vault", unlock: vi.fn(), unlockWithPhrase, forgetDevice }) }));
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
/** What the page hands to `bootstrap`. */
const call = (mnemonic: string) => ({ mnemonic, ask: expect.any(Function) });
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

const paste = (el: HTMLInputElement, data: string) =>
  act(async () => {
    const e = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(e, { clipboardData: { getData: () => data } });
    el.dispatchEvent(e);
    return e;
  });
const inputs = () => [...host.querySelectorAll("input")];
const asked = () => [...host.querySelectorAll("label span:first-child")].map((x) => Number(x.textContent!.match(/^Word #(\d+)$/)![1]));
const right = (i: number) => B.split(" ")[asked()[i] - 1];
const leave = (i: number) => act(async () => inputs()[i].dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
const MISMATCH = "At least one word doesn’t match";
const ONE_WORD = "Each box takes one word. Nothing was filled in.";

// Safari can refuse a passkey question that comes some seconds after the click,
// and the account's address is read from the relay before this one.
describe("a refused passkey question", () => {
  const ONE_MORE = "The passkey step did not open, or it was closed. Press the button to go on.";
  const refused = () => Promise.reject(new DOMException("no", "NotAllowedError"));
  let question: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    question = vi.fn().mockImplementationOnce(refused).mockResolvedValue(undefined);
    bootstrap.mockImplementation(async ({ ask }) => ask(question));
  });
  async function toRefusal() {
    await toCheck();
    await fillCheck();
    await click("Continue");
  }

  it("is asked again in a press, without setting up anew", async () => {
    await toRefusal();
    expect(text()).toContain(ONE_MORE);
    // The question is asked while the press is handled, not after it.
    await act(async () => {
      button("Continue with passkey").click();
      expect(question).toHaveBeenCalledTimes(2);
    });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain(ONE_MORE);
    expect(text()).not.toContain("isn’t set up");
  });

  it("can be left with Cancel, and the phrase stays", async () => {
    await toRefusal();
    await click("Cancel");
    expect(text()).toContain("Your vault isn’t set up yet");
    expect(text()).toContain("The passkey step was cancelled.");
    expect(question).toHaveBeenCalledTimes(1);
    await click("Try again");
    expect(bootstrap).toHaveBeenLastCalledWith(expect.objectContaining({ mnemonic: B }));
  });
});

describe("four words at random positions are confirmed", () => {
  it("asks for four distinct positions, ascending, labelled by position", async () => {
    await toCheck();
    expect(asked()).toHaveLength(4);
    expect(new Set(asked()).size).toBe(4);
    expect(asked().every((n) => n >= 1 && n <= 12)).toBe(true);
    expect(asked()).toEqual([...asked()].sort((a, b) => a - b));
    expect(button("Continue").disabled).toBe(true);
  });

  for (let n = 0; n < 4; n++) {
    it(`a wrong, missing or partial answer ${n + 1} of 4 keeps Continue disabled, and it does nothing`, async () => {
      await toCheck();
      await fillCheck();
      expect(button("Continue").disabled).toBe(false);
      for (const bad of ["zoo", "", right(n).slice(0, 3), right(n) + "s"]) {
        await type(inputs()[n], bad);
        expect(button("Continue").disabled).toBe(true);
        await click("Continue");
      }
      expect(bootstrap).not.toHaveBeenCalled();
    });
  }

  it("the right words in the wrong boxes do not pass", async () => {
    await toCheck();
    const w = [0, 1, 2, 3].map(right);
    for (let i = 0; i < 4; i++) await type(inputs()[i], w[(i + 1) % 4]);
    const same = w.every((x, i) => x === w[(i + 1) % 4]);
    expect(button("Continue").disabled).toBe(!same);
  });

  for (const phrase of ["legal winner thank year", B + " zoo"]) {
    it(`a phrase of ${phrase.split(" ").length} words can never pass`, async () => {
      generatePhrase.mockReset().mockReturnValue(phrase);
      await toCheck();
      for (let i = 0; i < inputs().length; i++) await type(inputs()[i], phrase.split(" ")[asked()[i] - 1] ?? "");
      expect(button("Continue").disabled).toBe(true);
    });
  }

  it("case and stray spaces do not matter", async () => {
    await toCheck();
    await fillCheck();
    await type(inputs()[0], `  ${right(0).toUpperCase()} `);
    expect(button("Continue").disabled).toBe(false);
  });

  it("new positions, and empty boxes, every time the user returns from the phrase", async () => {
    await toCheck();
    for (let i = 0; i < 25; i++) {
      const before = asked().join();
      await type(inputs()[0], "zoo");
      await click("Show the phrase again");
      await click("I’ve written it down");
      expect(asked().join()).not.toBe(before);
      expect(inputs().map((x) => x.value)).toEqual(["", "", "", ""]);
      expect(text()).not.toContain(MISMATCH);
    }
  });

  it("a draw that repeats the last set is thrown away", async () => {
    const queue = [0, 0, 0, 0, /* return: */ 0, 0, 0, 0, 5, 5, 5, 5];
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => {
      (a as unknown as Uint8Array)[0] = queue.shift() ?? 7;
      return a;
    });
    await toCheck();
    expect(asked()).toEqual([1, 2, 3, 4]);
    await click("Show the phrase again");
    await click("I’ve written it down");
    spy.mockRestore();
    expect(asked()).toEqual([6, 7, 8, 9]);
  });

  it("the positions stay the same while the check is open, whatever is typed", async () => {
    await toCheck();
    const before = asked();
    for (const w of ["zoo", "abandon", ""]) for (let i = 0; i < 4; i++) {
      await type(inputs()[i], w);
      await leave(i);
    }
    await paste(inputs()[0], B);
    await click("Continue");
    expect(asked()).toEqual(before);
  });

  it("the phrase is not on the page while the check is open; going back shows it", async () => {
    const html = () => host.innerHTML.toLowerCase();
    await toCheck();
    for (const w of new Set(B.split(" "))) expect(html()).not.toMatch(new RegExp("\\b" + w + "\\b"));
    await click("Show the phrase again");
    expect([...host.querySelectorAll("li span:last-child")].map((x) => x.textContent)).toEqual(B.split(" "));
  });
});

describe("a wrong answer tells nothing about a single word", () => {
  it("one message, only when all four boxes are filled and one is left", async () => {
    await toCheck();
    for (let i = 0; i < 3; i++) {
      await type(inputs()[i], "zoo");
      await leave(i);
      expect(text()).not.toContain(MISMATCH);
    }
    await type(inputs()[3], "zoo");
    expect(text()).not.toContain(MISMATCH);
    await leave(3);
    expect(text()).toContain(MISMATCH);
  });

  it("the page looks the same whichever word is wrong, and how many", async () => {
    await toCheck();
    const looks: string[] = [];
    for (let mask = 1; mask < 16; mask++) {
      for (let i = 0; i < 4; i++) await type(inputs()[i], mask & (1 << i) ? "zoo" : right(i));
      await leave(3);
      // `disabled` is compared as a count: toggling it moves it within the tag.
      const plain = host.innerHTML.replace(/ value="[^"]*"/g, "").replace(/ disabled=""/g, "");
      looks.push(`${host.querySelectorAll(":disabled").length} ${plain}`);
    }
    expect(looks[0]).toContain(MISMATCH);
    expect(new Set(looks).size).toBe(1);
  });

  it("never shows a right word", async () => {
    await toCheck();
    for (let i = 0; i < 4; i++) await type(inputs()[i], "zoo");
    await leave(3);
    for (let i = 0; i < 4; i++) expect(host.innerHTML).not.toMatch(new RegExp(`[>"#: ]${right(i)}[<". ]`));
  });

  it("the message goes when an answer changes, and when all are right", async () => {
    await toCheck();
    await fillCheck(true);
    await leave(0);
    expect(text()).toContain(MISMATCH);
    await type(inputs()[0], "z");
    expect(text()).not.toContain(MISMATCH);
    await fillCheck();
    await leave(0);
    expect(text()).not.toContain(MISMATCH);
  });
});

describe("a box takes one word", () => {
  for (const [name, data] of [
    ["the whole phrase", B],
    ["one word per line", B.split(" ").join("\r\n")],
    ["a numbered list", B.split(" ").map((w, i) => `${i + 1}. ${w}`).join("\n")],
    ["exactly four words", "legal winner thank year"],
    ["two words", "legal winner"],
    ["two words with a comma", "legal,winner"],
  ] as const) {
    it(`pasting ${name} fills nothing, in any box, and says so`, async () => {
      for (const box of [0, 3]) {
        await act(async () => root.render(<MemoryRouter key={`${name}${box}`}><BootstrapPage /></MemoryRouter>));
        generatePhrase.mockReset().mockReturnValue(B);
        await toCheck();
        await type(inputs()[1], "keep");
        const e = await paste(inputs()[box], data);
        expect(e.defaultPrevented).toBe(true);
        expect(inputs().map((x) => x.value)).toEqual(["", "keep", "", ""]);
        expect(text()).toContain(ONE_WORD);
      }
    });
  }

  it("pasting one word is left to the browser, with no message", async () => {
    await toCheck();
    const e = await paste(inputs()[0], ` ${right(0)}\n`);
    expect(e.defaultPrevented).toBe(false);
    expect(text()).not.toContain(ONE_WORD);
  });

  it("typing, dictating or autofilling several words into a box fills nothing and says so", async () => {
    await toCheck();
    await type(inputs()[1], "keep");
    await type(inputs()[0], B);
    expect(inputs().map((x) => x.value)).toEqual(["", "keep", "", ""]);
    expect(text()).toContain(ONE_WORD);
    await type(inputs()[0], "zoo");
    expect(text()).not.toContain(ONE_WORD);
  });
});

describe("what the check says", () => {
  it("does not claim to prove the whole phrase, and says nothing can be recovered", async () => {
    await click("Create a new vault");
    expect(text()).toContain("Check every word of your copy against this list");
    await click("I’ve written it down");
    expect(text()).toContain("Type these 4 words from your own copy.");
    expect(text()).toContain("This checks only these 4 words");
    expect(text()).toContain("check every word of your copy");
    expect(text()).toContain("A lost or wrongly saved phrase cannot be recovered.");
    expect(text()).not.toMatch(/all 12|confirm you saved it|your phrase is (safe|correct|right)|last chance/i);
  });
});

describe("a checked phrase", () => {
  it("Continue passes exactly the confirmed phrase, and nothing else", async () => {
    await toCheck();
    await fillCheck();
    await click("Continue");
    expect(bootstrap.mock.calls).toEqual([[call(B)]]);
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
      expect(bootstrap.mock.calls).toEqual([[call(B)], [call(B)], [call(B)]]);
      expect(generatePhrase).toHaveBeenCalledTimes(1);
    });

    it(`${name}: retry uses the identical imported phrase`, async () => {
      bootstrap.mockRejectedValueOnce(error);
      await importPhrase();
      await click(retry);
      expect(bootstrap.mock.calls).toEqual([[call(A)], [call(A)]]);
    });
  }

  it("after a failed sign-in, Try again waits and says so", async () => {
    const { signIn, resetSignInMemory } = await import("../lib/auth/signIn");
    resetSignInMemory();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    bootstrap.mockImplementationOnce(async () => {
      await signIn({ serverUrl: "https://relay.example.test", smartAccount: "0x" + "11".repeat(20), sign: () => "" });
    });
    await toCheck();
    await fillCheck();
    await click("Continue");
    expect(button("Try again in 1 second").disabled).toBe(true);
    await act(async () => void vi.advanceTimersByTime(1000));
    expect(button("Try again").disabled).toBe(false);
    vi.useRealTimers();
    resetSignInMemory();
  });

  it("shows our sentence and a code, never the text of the error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    bootstrap.mockRejectedValueOnce(new Error('register → 500: {"trace":"at db"}'));
    await toCheck();
    await fillCheck();
    await click("Continue");
    expect(text()).toContain("please tell us and give this code: E9.");
    expect(text()).not.toContain("trace");
    vi.restoreAllMocks();
  });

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
    expect(bootstrap).toHaveBeenLastCalledWith(call(B));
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

describe("import gate", () => {
  for (const [name, value] of [
    ["empty", ""],
    ["eleven words", A.split(" ").slice(1).join(" ")],
    ["a word that is not in the list", A.replace("about", "aboot")],
    ["a wrong checksum", A.replace("about", "abandon")],
  ] as const) {
    it(`${name}: Restore vault is disabled and does nothing`, async () => {
      await click("I have a recovery phrase");
      await type(host.querySelector("textarea")!, value);
      expect(button("Restore vault").disabled).toBe(true);
      await click("Restore vault");
      expect(bootstrap).not.toHaveBeenCalled();
    });
    it(`${name}: Restore & enrol passkey is disabled and does nothing`, async () => {
      const { UnlockPage } = await import("./UnlockPage");
      unlockWithPhrase.mockReset();
      await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
      await click("I already have one");
      await type(host.querySelector("textarea")!, value);
      expect(button("Restore & enrol passkey").disabled).toBe(true);
      await click("Restore & enrol passkey");
      expect(unlockWithPhrase).not.toHaveBeenCalled();
    });
  }

  it("a valid phrase enables it", async () => {
    await click("I have a recovery phrase");
    await type(host.querySelector("textarea")!, A);
    expect(button("Restore vault").disabled).toBe(false);
  });
});

/** Every string (and string in an object) held by a mounted component's hooks. */
function heldState(): string {
  type Hook = { memoizedState: unknown; queue?: unknown; next: Hook | null };
  type Fiber = { tag: number; memoizedState: Hook | null; child: Fiber | null; sibling: Fiber | null };
  const key = Object.keys(host).find((k) => k.startsWith("__reactContainer$"))!;
  const out: string[] = [];
  const walk = (f: Fiber | null) => {
    for (; f; f = f.sibling) {
      // useState/useReducer hooks only: they are the ones with an update queue.
      if (f.tag === 0) for (let h = f.memoizedState; h; h = h.next) if (h.queue) out.push(JSON.stringify(h.memoizedState) ?? "");
      walk(f.child);
    }
  };
  const container = (host as unknown as Record<string, Fiber & { stateNode: { current: Fiber } }>)[key];
  walk(container.stateNode.current.child);
  return out.join("\n");
}

describe("the phrase does not outlive its use in page state", () => {
  it("the probe sees a held phrase (so the checks below can fail)", async () => {
    await click("Create a new vault");
    expect(heldState()).toContain(B);
    await click("I’ve written it down");
    await fillCheck();
    expect(heldState()).toMatch(/"(legal|winner|thank|year|wave|sausage|worth|useful|yellow)"/);
  });

  const clean = () => {
    const s = heldState();
    expect(s.toLowerCase()).not.toContain(B);
    expect(s.toLowerCase()).not.toContain(A);
    expect(s).not.toMatch(/"(legal|winner|thank|year|wave|sausage|worth|useful|yellow)"/);
  };

  it("cleared after a successful create", async () => {
    await toCheck();
    await fillCheck();
    await click("Continue");
    clean();
  });

  it("cleared after a successful import", async () => {
    await importPhrase();
    clean();
  });

  it("an import holds one copy while a retry is possible", async () => {
    bootstrap.mockRejectedValueOnce(new Error("x"));
    await importPhrase();
    expect(heldState().toLowerCase().split(A).length - 1).toBe(1);
  });

  for (const [name, go] of [
    ["created", async () => { await toCheck(); await fillCheck(); await click("Continue"); }],
    ["imported", importPhrase],
  ] as const) {
    it(`cleared on Start over (${name})`, async () => {
      bootstrap.mockRejectedValueOnce(new Error("x"));
      vi.stubGlobal("confirm", () => true);
      await go();
      await click("Start over");
      clean();
    });
  }

  for (const how of ["success", "Back"] as const) {
    it(`unlock page: cleared on ${how}`, async () => {
      const { UnlockPage } = await import("./UnlockPage");
      unlockWithPhrase.mockReset().mockResolvedValue(undefined);
      await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
      await click("I already have one");
      await type(host.querySelector("textarea")!, A);
      expect(heldState()).toContain(A);
      await click(how === "success" ? "Restore & enrol passkey" : "Back");
      clean();
    });
  }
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
    const restored = [A, { reEnrol: true, ask: expect.any(Function) }];
    expect(unlockWithPhrase.mock.calls).toEqual([restored, restored]);
  });

  // The restore also reads the account's address from the relay first.
  it("a refused passkey question is asked again in a press, without restoring anew", async () => {
    const { UnlockPage } = await import("./UnlockPage");
    const question = vi.fn().mockRejectedValueOnce(new DOMException("no", "NotAllowedError")).mockResolvedValue(undefined);
    unlockWithPhrase.mockReset().mockImplementation(async (_phrase, { ask }) => ask(question));
    await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
    await click("I already have one");
    await type(host.querySelector("textarea")!, A);
    await click("Restore & enrol passkey");
    // What goes on is the phrase that was sent: the box cannot say otherwise.
    expect(host.querySelector("textarea")!.disabled).toBe(true);
    await act(async () => {
      button("Continue with passkey").click();
      expect(question).toHaveBeenCalledTimes(2);
    });
    expect(unlockWithPhrase).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain("Continue with passkey");
  });

  for (const view of ["front", "recover"] as const) {
    for (const ok of [true, false]) {
      it(`Forget this device works on the ${view} view (${ok ? "confirmed" : "declined"})`, async () => {
        const { UnlockPage } = await import("./UnlockPage");
        forgetDevice.mockReset().mockResolvedValue(undefined);
        vi.stubGlobal("confirm", () => ok);
        await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
        if (view === "recover") {
          await click("I already have one");
          await type(host.querySelector("textarea")!, A);
        }
        await click("Forget this device");
        expect(forgetDevice).toHaveBeenCalledTimes(ok ? 1 : 0);
        expect(text().includes("Everything this app stored in this browser is gone")).toBe(ok);
        if (ok) expect(heldState()).not.toContain(A);
      });
    }

    it(`a failed Forget is reported on the ${view} view`, async () => {
      const { UnlockPage } = await import("./UnlockPage");
      forgetDevice.mockReset().mockRejectedValue(new Error("idb"));
      vi.stubGlobal("confirm", () => true);
      await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
      if (view === "recover") await click("I already have one");
      await click("Forget this device");
      expect(text()).toContain("Couldn’t forget this device");
      expect(text()).not.toContain("is gone");
    });
  }

  it("offers the phrase as the only way in", async () => {
    const { UnlockPage } = await import("./UnlockPage");
    await act(async () => root.render(<MemoryRouter key="unlock"><UnlockPage /></MemoryRouter>));
    await click("I already have one");
    expect(text()).not.toMatch(/Recover with passkey|backup/i);
    expect(host.querySelectorAll("input")).toHaveLength(0);
  });
});
