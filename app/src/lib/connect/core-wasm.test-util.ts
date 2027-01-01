/**
 * Test-only: the web-target @totalreclaw/core WASM initialised synchronously
 * from disk (node), exactly like src/lib/userop.golden.test.ts does. Use as
 *   vi.mock("../wasm", () => import("./core-wasm.test-util"));
 * so modules calling `loadCore()` get the real core in vitest.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as coreModule from "@totalreclaw/core/web";

type Core = typeof import("@totalreclaw/core/web");

const require = createRequire(import.meta.url);
const wasmPath = join(dirname(require.resolve("@totalreclaw/core/web")), "totalreclaw_core_bg.wasm");
(coreModule as unknown as { initSync: (m: { module: Uint8Array }) => void }).initSync({ module: readFileSync(wasmPath) });

// The published core has no vault-keys check yet. Until it does, a stand-in
// holds the tests to the shape.
const named = coreModule as unknown as { validateVaultKeysV1?: (json: string) => void };
const standIns: Record<string, unknown> = {};
if (!named.validateVaultKeysV1) {
  standIns.validateVaultKeysV1 = (json: string) => {
    const v = JSON.parse(json);
    const want = ["account", "provisioned_at", "provisioned_by", "schema", "vault", "version"];
    if (Object.keys(v).sort().join() !== want.join() || v.schema !== "vault-keys-v1" || v.version !== 1) {
      throw new Error("not vault keys");
    }
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v.provisioned_at)) throw new Error("not a time");
  };
}

export async function loadCore(): Promise<Core> {
  return { ...coreModule, ...standIns } as unknown as Core;
}
