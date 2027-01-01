// @vitest-environment jsdom
/**
 * A change in the vault is signed after several requests to the relay, so a
 * browser can refuse the passkey question. The page then asks again in a press.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ withMasterKey: vi.fn(), sent: [] as string[], keys: { walletAddress: "0x1111111111111111111111111111111111111111" } }));
vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ keys: h.keys, withMasterKey: h.withMasterKey, lock: vi.fn() }),
}));
vi.mock("../lib/api", async (orig) => ({
  ...(await orig<typeof import("../lib/api")>()),
  exportAllFacts: vi.fn(async () => [{}]),
  decryptVault: vi.fn(() => ({
    items: [
      { id: "a", claim: { id: "a", text: "Likes tea", type: "claim" }, type: "claim", pinned: false, createdAt: new Date(), writtenAt: new Date(), rawBlob: "" },
    ],
    unreadable: 0,
  })),
  deleteFact: vi.fn(async (id: string, _keys: unknown, sign: (hash: string) => Promise<string>) => {
    await sign("00");
    h.sent.push(id);
  }),
}));

const { MemoryPage } = await import("./MemoryPage");

let root: Root;
let host: HTMLDivElement;
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 10)));
async function press(label: string) {
  expect(button(label), `${label} in: ${text()}`).toBeDefined();
  await act(async () => button(label)!.click());
  await settle();
}

beforeEach(async () => {
  h.sent.length = 0;
  h.withMasterKey.mockReset().mockRejectedValueOnce(new DOMException("no", "NotAllowedError")).mockResolvedValue("sig");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MemoryPage />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await settle();
  await press("Facts");
  await press("Forget"); // the card's question
  await press("Forget"); // yes
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("a refused passkey question for a change in the vault", () => {
  it("is shown over the page, and the press signs the change that waits", async () => {
    const dialog = host.querySelector('[aria-label="Passkey"]');
    expect(dialog?.textContent).toContain("Continue with passkey");
    expect(h.sent).toEqual([]);
    // The keyboard starts on the button, not on the page behind.
    expect(document.activeElement).toBe(button("Continue with passkey"));
    await act(async () => {
      button("Continue with passkey")!.click();
      expect(h.withMasterKey).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(h.sent).toEqual(["a"]);
    expect(host.querySelector('[aria-label="Passkey"]')).toBeNull();
    expect(text()).not.toContain("Likes tea");
  });

  it("Cancel sends nothing and says so", async () => {
    await press("Cancel");
    expect(h.sent).toEqual([]);
    expect(h.withMasterKey).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Likes tea");
    expect(text()).toContain("passkey step was cancelled");
    expect(host.querySelector('[aria-label="Passkey"]')).toBeNull();
  });
});
