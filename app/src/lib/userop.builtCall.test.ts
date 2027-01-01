/**
 * The client signs only the call that it built itself.
 *
 * Drives the real `submitUserOp` with the shipped web-target core against a
 * fake relay. The submitted operation must hold the client's own sender, nonce
 * and call, and only the paymaster, gas and fee fields from the relay, and it
 * must be sponsored. Signing uses the real core signer and a public test key.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Core } from "./wasm";

let core: Core;
vi.mock("./wasm", () => ({ loadCore: async () => core }));

import { submitCall, submitUserOp } from "./userop";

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
// NOT a real vault key: the public "abandon" test key (see userop.golden.test.ts).
const TEST_KEY = "1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727";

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

type Opts = { extra?: Record<string, string>; sponsor?: unknown; nonce?: unknown; sent?: Record<string, string>[]; price?: Record<string, unknown>; estimate?: Record<string, unknown>;
  /** What happens while the passkey step takes its time. */
  whileSigning?: (answers: Record<string, unknown>) => void };

async function write(payloads: Uint8Array[], opts: Opts = {}) {
  const extra = opts.extra ?? {};
  const sent = opts.sent ?? [];
  const hashed: string[] = [];
  const price = { maxFeePerGas: "0x3b9aca00", maxPriorityFeePerGas: "0x3b9aca00" };
  const answers: Record<string, unknown> = {
    pimlico_getUserOperationGasPrice: { fast: { ...price, ...extra, ...opts.price }, ...extra },
    eth_getCode: "0x6001",
    eth_call: "nonce" in opts ? opts.nonce : "0x0",
    eth_estimateUserOperationGas: {
      callGasLimit: "0x10000", verificationGasLimit: "0x10000", preVerificationGas: "0x10000", ...extra, ...opts.estimate,
    },
    pm_sponsorUserOperation: opts.sponsor ?? { ...SPONSOR, ...extra },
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
    keys: { walletAddress: SENDER, bearer: "ab".repeat(32) } as never,
    dataEdgeAddress: DATA_EDGE,
    chainId: 100,
    sign: async (hash) => {
      hashed.push(hash);
      opts.whileSigning?.(answers);
      return core.signUserOp(hash, TEST_KEY); // hex without 0x
    },
  });
  const settled = done.then(() => null, (error: Error) => error);
  await vi.runAllTimersAsync();
  const error = await settled;
  if (error) throw Object.assign(error, { signed: hashed.length });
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
    const { sent, hashed } = await write(payloads, { extra });
    const callData =
      payloads.length === 1
        ? core.encodeSingleCallTo(payloads[0], DATA_EDGE)
        : core.encodeBatchCallTo(
            JSON.stringify(payloads.map((p) => Buffer.from(p).toString("hex"))),
            DATA_EDGE,
          );
    expect(sent).toHaveLength(1);
    const op = sent[0];
    const hash = core.hashUserOp(JSON.stringify(op), core.getEntryPointAddress(), 100n);
    expect(op).toEqual({
      ...SPONSOR,
      sender: SENDER,
      nonce: "0x0",
      callData: hex(callData),
      signature: `0x${core.signUserOp(hash, TEST_KEY)}`,
    });
    expect(hashed).toEqual([hash]);
  });

  const { paymaster: _paymaster, ...noPaymaster } = SPONSOR;
  it.each([
    ["missing", noPaymaster],
    ["null", { ...SPONSOR, paymaster: null }],
    ["too short", { ...SPONSOR, paymaster: "0x1234" }],
    ["not hex", { ...SPONSOR, paymaster: `0x${"zz".repeat(20)}` }],
    ["not a string", { ...SPONSOR, paymaster: 5 }],
    ["the zero address", { ...SPONSOR, paymaster: `0x${"0".repeat(40)}` }],
    ["too long", { ...SPONSOR, paymaster: `0x${"22".repeat(21)}` }],
    ["with text before it", { ...SPONSOR, paymaster: `junk0x${"22".repeat(20)}` }],
  ])("paymaster %s: nothing is signed or sent", async (_label, sponsor) => {
    const sent: Record<string, string>[] = [];
    await expect(write(payloads, { sponsor, sent })).rejects.toMatchObject({
      message: "The relay did not sponsor this write. Nothing was signed.",
      signed: 0,
    });
    expect(sent).toEqual([]);
  });

  it.each([
    ["with a non-zero key", `0x1${"0".repeat(16)}`],
    ["too long", `0x${"0".repeat(65)}`],
    ["not hex", "0xzz"],
    ["not a string", 5],
  ])("nonce %s: nothing is signed or sent", async (_label, nonce) => {
    const sent: Record<string, string>[] = [];
    await expect(write(payloads, { nonce, sent })).rejects.toMatchObject({
      message: "The account nonce is not usable. Nothing was signed.",
      signed: 0,
    });
    expect(sent).toEqual([]);
  });

  it.each([
    ["a 32-byte word", `0x${"0".repeat(63)}5`, `0x${"0".repeat(63)}5`],
    ["the largest of key 0", `0x${"f".repeat(16)}`, `0x${"f".repeat(16)}`],
    ["empty", "", "0x0"],
    ["0x", "0x", "0x0"],
  ])("nonce %s: used", async (_label, nonce, expected) => {
    const { sent } = await write(payloads, { nonce });
    expect(sent[0].nonce).toBe(expected);
  });

  it.each([
    ...Object.keys(SPONSOR)
      .filter((k) => k !== "paymaster" && k !== "paymasterData")
      .map((field) => [`${field} without 0x`, field, "1000"] as const),
    ["a fee empty", "maxFeePerGas", ""],
    ["a fee 0x only", "maxFeePerGas", "0x"],
    ["a fee not hex", "maxFeePerGas", "0xzz"],
    ["a fee of 33 digits", "maxFeePerGas", `0x${"1".repeat(33)}`],
    ["a fee with text after it", "maxFeePerGas", "0x10 "],
    ["a fee not a string", "maxFeePerGas", 5],
    ["a fee as a list", "maxFeePerGas", ["0x10"]],
  ])("%s: nothing is signed or sent", async (_label, field, value) => {
    const sent: Record<string, string>[] = [];
    await expect(write(payloads, { sponsor: { ...SPONSOR, [field]: value }, sent })).rejects.toMatchObject({
      message: "The relay did not sponsor this write. Nothing was signed.",
      signed: 0,
    });
    expect(sent).toEqual([]);
  });

  it("a fee of 32 hex digits is used", async () => {
    const widest = `0x${"f".repeat(32)}`;
    const { sent } = await write(payloads, { sponsor: { ...SPONSOR, maxFeePerGas: widest } });
    expect(sent[0].maxFeePerGas).toBe(widest);
  });

  // The finished operation is checked, so a value from the gas price or the batch
  // estimate is refused too when the sponsor answer does not set that field.
  const without = (field: string) => Object.fromEntries(Object.entries(SPONSOR).filter(([k]) => k !== field));
  const absent = (field: string) => [without(field), { ...SPONSOR, [field]: null }];
  const padded = (value: string) => `0x${value.padStart(64, "0")}`;
  const refusedWith = async (opts: Opts) => {
    const sent: Record<string, string>[] = [];
    await expect(write(payloads, { ...opts, sent })).rejects.toMatchObject({
      message: "The relay did not sponsor this write. Nothing was signed.",
      signed: 0,
    });
    expect(sent).toEqual([]);
  };

  it.each(["maxFeePerGas", "maxPriorityFeePerGas"])("a bad gas price %s", async (field) => {
    for (const sponsor of absent(field)) {
      for (const value of ["1000", `0x1${"0".repeat(32)}`, null]) {
        await refusedWith({ sponsor, price: { [field]: value } });
      }
    }
  });

  it.each(payloads.length > 1 ? ["callGasLimit", "verificationGasLimit", "preVerificationGas"] : [])(
    "a bad batch estimate %s",
    async (field) => {
      for (const sponsor of absent(field)) await refusedWith({ sponsor, estimate: { [field]: "1000" } });
    },
  );

  it("a padded number above 128 bits, and paymasterData that is not whole bytes", async () => {
    await refusedWith({ sponsor: { ...SPONSOR, maxFeePerGas: padded(`1${"0".repeat(32)}`) } });
    for (const paymasterData of ["0x1", "01", "0xzz", 5]) {
      await refusedWith({ sponsor: { ...SPONSOR, paymasterData } });
    }
  });

  it("a fee from the gas price is used", async () => {
    const { sent } = await write(payloads, { sponsor: without("maxFeePerGas") });
    expect(sent[0].maxFeePerGas).toBe("0x3b9aca00");
  });

  it("a zero-padded number is signed and sent as it is", async () => {
    const { sent } = await write(payloads, {
      sponsor: { ...SPONSOR, maxFeePerGas: padded("3b9aca01"), paymasterData: "0x" },
    });
    expect(sent[0].maxFeePerGas).toBe(padded("3b9aca01"));
    const hash = core.hashUserOp(JSON.stringify(sent[0]), core.getEntryPointAddress(), 100n);
    expect(sent[0].signature).toBe(`0x${core.signUserOp(hash, TEST_KEY)}`);
  });

  it("a null field leaves the client's own value", async () => {
    const { sent } = await write(payloads, { sponsor: { ...SPONSOR, maxFeePerGas: null } });
    expect(sent[0].maxFeePerGas).toBe("0x3b9aca00");
  });
});

describe("submitCall", () => {
  const FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985";
  const FACTORY_DATA = "0x5fbfb9cf" + "00".repeat(64);

  async function call(factory: boolean, code = "0x") {
    const sent: Record<string, string>[] = [];
    const answers: Record<string, unknown> = {
      pimlico_getUserOperationGasPrice: { fast: { maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1" } },
      eth_getCode: code,
      eth_call: "0x0",
      pm_sponsorUserOperation: SPONSOR,
      eth_sendUserOperation: `0x${"e".repeat(64)}`,
      eth_getUserOperationReceipt: { success: true, receipt: { transactionHash: "0xabc" } },
    };
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      const req = JSON.parse(init.body);
      if (req.method === "eth_sendUserOperation") sent.push(req.params[0]);
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answers[req.method] }));
    });
    vi.useFakeTimers();
    const hashed: string[] = [];
    const done = submitCall(
      { callData: "0x12345678", ...(factory ? { factory: FACTORY, factoryData: FACTORY_DATA } : {}) },
      {
        keys: { walletAddress: SENDER, bearer: "ab".repeat(32) } as never,
        chainId: 100,
        sign: async (hash) => {
          hashed.push(hash);
          return "11".repeat(65);
        },
      },
    ).then((r) => ({ ok: r }), (e: Error) => ({ error: e }));
    await vi.advanceTimersByTimeAsync(5000);
    return { result: await done, sent, hashed };
  }

  it("creates the account in the same operation, and signs the factory too", async () => {
    const { result, sent, hashed } = await call(true);
    expect("ok" in result && result.ok.success).toBe(true);
    expect(sent[0]).toMatchObject({ sender: SENDER, callData: "0x12345678", factory: FACTORY, factoryData: FACTORY_DATA });
    const op = sent[0];
    const entryPoint = core.getEntryPointAddress();
    expect(hashed[0]).toBe(core.hashUserOp(JSON.stringify(op), entryPoint, 100n));
    expect(hashed[0]).not.toBe(
      core.hashUserOp(JSON.stringify({ ...op, factory: undefined, factoryData: undefined }), entryPoint, 100n),
    );
  });

  it("without a factory, sends none and needs an account that exists", async () => {
    const missing = await call(false);
    expect("error" in missing.result).toBe(true);
    expect(missing.sent).toEqual([]);
    const there = await call(false, "0x6001");
    expect(there.sent[0]).not.toHaveProperty("factory");
    expect(there.sent[0].callData).toBe("0x12345678");
  });
});

describe("waiting for the receipt", () => {
  it("ends after a few minutes also when the relay stops answering", async () => {
    let asked = 0;
    const answers: Record<string, unknown> = {
      pimlico_getUserOperationGasPrice: { fast: { maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1" } },
      eth_getCode: "0x6001",
      eth_call: "0x0",
      pm_sponsorUserOperation: SPONSOR,
      eth_sendUserOperation: `0x${"e".repeat(64)}`,
    };
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      const { method } = JSON.parse(init.body);
      if (method === "eth_getUserOperationReceipt") {
        asked++;
        // A request that runs into its time limit.
        await new Promise((_resolve, reject) => setTimeout(reject, 30_000, new Error("timed out")));
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answers[method] }));
    });
    vi.useFakeTimers();
    const done = submitCall(
      { callData: "0x00" },
      {
        keys: { walletAddress: SENDER, bearer: "ab".repeat(32) } as never,
        chainId: 100,
        sign: async (hash) => core.signUserOp(hash, TEST_KEY),
      },
    );
    await vi.runAllTimersAsync();
    expect(await done).toMatchObject({ success: false });
    expect(asked).toBeLessThan(8);
  });
});

// A passkey question can wait for another press, so any time can pass between
// what the user saw and the signature.
describe("a signature that took its time", () => {
  const payloads = [bytes("fact-one")];
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it.each<[string, Opts["whileSigning"]]>([
    ["another change of this account went through", (answers) => (answers.eth_call = "0x1")],
    ["more than two minutes passed", () => later(121_000)],
  ])("is not sent when %s", async (_name, whileSigning) => {
    const sent: Record<string, string>[] = [];
    const error = await write(payloads, { sent, whileSigning }).then(() => null, (e: Error) => e);
    expect(error?.message).toBe(
      "Nothing was changed: this waited too long, or your vault changed meanwhile. Try again.",
    );
    expect(sent).toHaveLength(0);
  });

  // A node that is behind answers a lower number: that is not a change.
  it("is sent when the second answer is behind the first", async () => {
    const sent: Record<string, string>[] = [];
    await write(payloads, { sent, nonce: "0x5", whileSigning: (answers) => (answers.eth_call = "0x4") });
    expect(sent).toHaveLength(1);
  });

  it("is not sent when the second answer cannot be read, and says that much", async () => {
    const sent: Record<string, string>[] = [];
    const whileSigning: Opts["whileSigning"] = (answers) => (answers.eth_call = "nonsense");
    const error = await write(payloads, { sent, whileSigning }).then(() => null, (e: Error) => e);
    expect(error?.message).toBe("The account nonce is not usable. Nothing was sent.");
    expect(sent).toHaveLength(0);
  });

  it("is sent once when nothing changed", async () => {
    const { sent, hashed } = await write(payloads, { whileSigning: () => later(110_000) });
    expect(sent).toHaveLength(1);
    expect(hashed).toHaveLength(1);
  });
});
