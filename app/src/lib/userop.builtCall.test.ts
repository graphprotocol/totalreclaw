/**
 * The client signs only the call that it built itself.
 *
 * Drives the real `submitUserOp` with the shipped web-target core against a
 * fake relay. The submitted operation must hold the client's own sender, nonce
 * and call, and only the paymaster, gas and fee fields from the relay.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Core } from "./wasm";

let core: Core;
vi.mock("./wasm", () => ({ loadCore: async () => core }));

import { submitUserOp } from "./userop";

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const dir = dirname(require.resolve("@totalreclaw/core/web"));
  core = (await import("@totalreclaw/core/web")) as unknown as Core;
  (core as unknown as { initSync: (m: { module: Uint8Array }) => void }).initSync({
    module: readFileSync(join(dir, "totalreclaw_core_bg.wasm")),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const SENDER = "0x1111111111111111111111111111111111111111";
const DATA_EDGE = "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6";
const SIGNATURE = `0x${"22".repeat(65)}`;

const SPONSOR = {
  callGasLimit: "0x30000",
  verificationGasLimit: "0x40000",
  preVerificationGas: "0x10000",
  maxFeePerGas: "0x3b9aca01",
  maxPriorityFeePerGas: "0x3b9aca01",
  paymaster: "0x2222222222222222222222222222222222222222",
  paymasterData: "0x01",
  paymasterVerificationGasLimit: "0x20000",
  paymasterPostOpGasLimit: "0x1000",
};

const OTHER_VALUES = {
  sender: "0x9999999999999999999999999999999999999999",
  callData: "0xdeadbeef",
  nonce: "0x63",
  factory: "0x8888888888888888888888888888888888888888",
  factoryData: "0xbadc0de0",
  signature: `0x${"11".repeat(65)}`,
  initCode: "0x1234",
  paymasterAndData: "0x1234",
};

async function write(payloads: Uint8Array[], extra: Record<string, string>) {
  const sent: Record<string, string>[] = [];
  const hashed: string[] = [];
  const price = { maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x3b9aca00" };
  const answers: Record<string, unknown> = {
    pimlico_getUserOperationGasPrice: { fast: { ...price, ...extra }, ...extra },
    eth_getCode: "0x6001",
    eth_call: "0x0",
    eth_estimateUserOperationGas: {
      callGasLimit: "0x10000", verificationGasLimit: "0x10000", preVerificationGas: "0x10000", ...extra,
    },
    pm_sponsorUserOperation: { ...SPONSOR, ...extra },
    eth_sendUserOperation: `0x${"e".repeat(64)}`,
    eth_getUserOperationReceipt: { success: true, receipt: { transactionHash: "0xabc" } },
  };
  vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body);
    if (req.method === "eth_sendUserOperation") sent.push(req.params[0]);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answers[req.method] }));
  });
  vi.useFakeTimers();
  const done = submitUserOp(payloads, {
    keys: { walletAddress: SENDER, authKeyHex: "ab".repeat(32) } as never,
    dataEdgeAddress: DATA_EDGE,
    chainId: 100,
    sign: async (hash) => {
      hashed.push(hash);
      return SIGNATURE;
    },
  });
  await vi.runAllTimersAsync();
  await done;
  return { sent, hashed };
}

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
const bytes = (s: string) => new TextEncoder().encode(s);

describe.each([
  ["single", [bytes("fact-one")]],
  ["batch", [bytes("fact-one"), bytes("fact-two")]],
])("%s", (_name, payloads) => {
  it.each([
    ["a normal answer", {}],
    ["an answer with more fields", OTHER_VALUES],
  ])("%s: the signed operation is the one the client built", async (_label, extra) => {
    const { sent, hashed } = await write(payloads, extra);
    const callData =
      payloads.length === 1
        ? core.encodeSingleCallTo(payloads[0], DATA_EDGE)
        : core.encodeBatchCallTo(
            JSON.stringify(payloads.map((p) => Buffer.from(p).toString("hex"))),
            DATA_EDGE,
          );
    expect(sent).toHaveLength(1);
    const op = sent[0];
    expect(op).toEqual({
      ...SPONSOR,
      sender: SENDER,
      nonce: "0x0",
      callData: hex(callData),
      signature: SIGNATURE,
    });
    expect(hashed).toEqual([
      core.hashUserOp(JSON.stringify(op), core.getEntryPointAddress(), 100n),
    ]);
  });
});
