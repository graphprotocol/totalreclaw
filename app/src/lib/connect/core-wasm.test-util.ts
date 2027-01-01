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

export async function loadCore(): Promise<Core> {
  return coreModule as unknown as Core;
}
