// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SessionKeys, VaultItem } from "../lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ withMasterKey: async () => "sig" }),
}));
vi.mock("../lib/api", async (orig) => ({
  ...(await orig<typeof import("../lib/api")>()),
  deleteFact: vi.fn(async () => undefined),
  batchDeleteFacts: vi.fn(async () => undefined),
  setPinStatus: vi.fn(async () => ({
    idempotent: false,
    newFactId: "new-id",
  })),
}));

import { useDeleteFact, useBatchDelete, usePinFact, VAULT_QUERY_KEY, VAULT_HISTORY_QUERY_KEY, type VaultData } from "./useVault";

const OWNER = "0xAbCdEf0123456789aBcDeF0123456789abcdef01";
const LOWER = OWNER.toLowerCase();
const KEYS = { walletAddress: OWNER } as unknown as SessionKeys;

function item(id: string): VaultItem {
  return { id, claim: { id: `c-${id}` }, type: "claim", pinned: false } as unknown as VaultItem;
}

let qc: QueryClient;
let invalidate: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  qc = new QueryClient();
  qc.setQueryData<VaultData>(VAULT_QUERY_KEY, { items: [item("a"), item("b"), item("c")], unreadable: 0 });
  invalidate = vi.spyOn(qc, "invalidateQueries");
});

async function run<T>(useHook: () => T, call: (h: T) => Promise<unknown>) {
  let hook!: T;
  function Probe() {
    hook = useHook();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  await act(async () => {
    await call(hook);
  });
  await act(async () => root.unmount());
}

const ids = () => qc.getQueryData<VaultData>(VAULT_QUERY_KEY)!.items.map((i) => i.id);
const historyInvalidated = () =>
  invalidate.mock.calls.some(
    (c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey) === JSON.stringify(VAULT_HISTORY_QUERY_KEY),
  );

describe("cache eviction after a delete normalises the id", () => {
  it("single delete by composite id (any case) evicts the payload-id item", async () => {
    await run(
      () => useDeleteFact(KEYS),
      (m) => m.mutateAsync(`${OWNER}:a`),
    );
    expect(ids()).toEqual(["b", "c"]);
    expect(historyInvalidated()).toBe(true);
  });
  it("single delete by bare id still works", async () => {
    await run(
      () => useDeleteFact(KEYS),
      (m) => m.mutateAsync("b"),
    );
    expect(ids()).toEqual(["a", "c"]);
  });
  it("batch delete with mixed forms evicts all", async () => {
    await run(
      () => useBatchDelete(KEYS),
      (m) => m.mutateAsync([`${LOWER}:a`, "c"]),
    );
    expect(ids()).toEqual(["b"]);
    expect(historyInvalidated()).toBe(true);
  });
});

describe("supersession", () => {
  it("invalidates the history cache", async () => {
    await run(
      () => usePinFact(KEYS),
      (m) => m.mutateAsync({ item: item("a"), target: "pinned" }),
    );
    expect(ids()).toContain("new-id");
    expect(historyInvalidated()).toBe(true);
  });
});
