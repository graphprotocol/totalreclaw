/**
 * A local copy of the chain, and the relay in front of it, for runs on one
 * machine: anvil forks Gnosis (it only reads from the public node), the new
 * account code is deployed on the copy, a paymaster that pays for everything
 * stands in for the sponsor, and /v1/bundler sends operations to the
 * EntryPoint itself. No vault is stored: the memory index answers empty.
 *
 *   ACCOUNT_ARTIFACT=<contracts/account/out/TotalReclawAccount.sol/TotalReclawAccount.json>
 *
 * Needs Foundry's `anvil` and `cast`. Keys below are anvil's public test keys.
 */
import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";

const run = promisify(execFile);

export const ENTRY_POINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";
export const FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985";
export const DATA_EDGE = "0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6";
const FUNDED_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const FUNDED = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const PAYMASTER = "0x00000000000000000000000000000000000fa1d0";
// Accepts every operation: returns ("", 0) from validatePaymasterUserOp.
const PAYMASTER_CODE = "0x604060005260606000f3";
const USER_OP_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";

const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word16 = (v) => BigInt(v ?? 0).toString(16).padStart(32, "0");

export async function startChain({ port = 8545, forkUrl = "https://rpc.gnosischain.com" } = {}) {
  const url = `http://127.0.0.1:${port}`;
  const anvil = spawn("anvil", ["--fork-url", forkUrl, "--port", String(port), "--silent"], { stdio: "ignore" });
  const stop = () => anvil.kill();
  process.on("exit", stop);

  async function rpc(method, params = []) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return response.json();
  }
  const ask = async (method, params) => {
    const answer = await rpc(method, params);
    if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
    return answer.result;
  };
  for (let i = 0; ; i++) {
    if (await ask("eth_chainId").then(() => true, () => false)) break;
    if (i > 300 || anvil.exitCode !== null) throw new Error("the local chain does not answer");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const cast = async (args) =>
    JSON.parse((await run("cast", ["send", "--json", "--rpc-url", url, "--private-key", FUNDED_KEY, ...args])).stdout);

  /** Call a contract as `from`, which need not have a key. */
  async function sendAs(from, to, data) {
    await ask("anvil_impersonateAccount", [from]);
    await ask("anvil_setBalance", [from, hex(10n ** 18n)]);
    const tx = await ask("eth_sendTransaction", [{ from, to, data, gas: "0x2dc6c0" }]);
    await ask("anvil_stopImpersonatingAccount", [from]);
    let receipt = null;
    while (!receipt) receipt = await ask("eth_getTransactionReceipt", [tx]);
    if (receipt.status !== "0x1") throw new Error("the transaction reverted");
  }

  /** The account code that takes server keys, deployed on the copy. */
  async function deployAccountCode() {
    const artifact = process.env.ACCOUNT_ARTIFACT;
    if (!artifact) throw new Error("ACCOUNT_ARTIFACT is not set");
    const code = JSON.parse(readFileSync(artifact, "utf8")).bytecode.object;
    const args = ENTRY_POINT.slice(2).padStart(64, "0");
    return (await cast(["--create", code + args])).contractAddress;
  }

  await ask("anvil_setCode", [PAYMASTER, PAYMASTER_CODE]);
  await cast([ENTRY_POINT, "depositTo(address)", PAYMASTER, "--value", "1ether"]);

  return { url, rpc, ask, sendAs, deployAccountCode, stop };
}

async function handleOps(chain, op) {
  const initCode = op.factory ? op.factory + (op.factoryData ?? "0x").slice(2) : "0x";
  const paymasterAndData = op.paymaster
    ? op.paymaster +
      word16(op.paymasterVerificationGasLimit) +
      word16(op.paymasterPostOpGasLimit) +
      (op.paymasterData ?? "0x").slice(2)
    : "0x";
  const packed = [
    op.sender,
    BigInt(op.nonce).toString(),
    initCode,
    op.callData,
    `0x${word16(op.verificationGasLimit)}${word16(op.callGasLimit)}`,
    BigInt(op.preVerificationGas).toString(),
    `0x${word16(op.maxPriorityFeePerGas)}${word16(op.maxFeePerGas)}`,
    paymasterAndData,
    op.signature,
  ];
  const { stdout } = await run("cast", [
    "send", "--json", "--rpc-url", chain.url, "--private-key", FUNDED_KEY, "--gas-limit", "5000000",
    ENTRY_POINT,
    "handleOps((address,uint256,bytes,bytes,bytes32,uint256,bytes32,bytes,bytes)[],address)",
    `[(${packed.join(",")})]`,
    FUNDED,
  ]);
  const receipt = JSON.parse(stdout);
  const event = receipt.logs.find((log) => log.topics[0] === USER_OP_EVENT);
  // data: nonce, success, actualGasCost, actualGasUsed
  const success = BigInt(`0x${event.data.slice(66, 130)}`) === 1n;
  return { hash: event.topics[1], success, transactionHash: receipt.transactionHash };
}

const TOKEN = "local-session";

/** The relay of the app, over the local chain. `seen` collects what was asked. */
export async function startRelay(chain) {
  const receipts = new Map();
  const seen = { owners: [], operations: [], logins: 0 };

  /** The relay pays for an operation only after the owner's sign-in. */
  async function bundler({ method, params }, signedIn) {
    if (method === "eth_call" || method === "eth_getCode") {
      const { result, error } = await chain.rpc(method, params);
      return error ? { error: { code: error.code, message: error.message } } : { result };
    }
    if (method === "pimlico_getUserOperationGasPrice") {
      const price = hex(BigInt(await chain.ask("eth_gasPrice")) * 2n + 1_000_000_000n);
      return { result: { fast: { maxFeePerGas: price, maxPriorityFeePerGas: "0x3b9aca00" } } };
    }
    if (method === "eth_estimateUserOperationGas" || method === "pm_sponsorUserOperation") {
      return {
        result: {
          callGasLimit: "0x100000",
          verificationGasLimit: "0x100000",
          preVerificationGas: "0x10000",
          paymaster: PAYMASTER,
          paymasterData: "0x",
          paymasterVerificationGasLimit: "0x10000",
          paymasterPostOpGasLimit: "0x1000",
        },
      };
    }
    if (method === "eth_sendUserOperation") {
      if (!signedIn) return { error: { code: -32501, message: "sign in first" } };
      try {
        const sent = await handleOps(chain, params[0]);
        receipts.set(sent.hash, { success: sent.success, receipt: { transactionHash: sent.transactionHash } });
        seen.operations.push(sent);
        return { result: sent.hash };
      } catch (e) {
        const reason = /AA\d\d[^"\\]*/.exec(String(e.stderr ?? e.message))?.[0] ?? "the operation was refused";
        return { error: { code: -32500, message: reason } };
      }
    }
    if (method === "eth_getUserOperationReceipt") return { result: receipts.get(params[0]) ?? null };
    return { error: { code: -32601, message: "method not found" } };
  }

  async function answer(path, query, body, headers) {
    if (path === "/v1/bundler") {
      const signedIn = headers.authorization === `Bearer ${TOKEN}`;
      return { jsonrpc: "2.0", id: body.id, ...(await bundler(body, signedIn)) };
    }
    // The owner's sign-in, as far as the app's side goes: no signature is checked here.
    if (path === "/v1/auth/challenge") {
      const nonce = `0x${randomBytes(16).toString("hex")}`;
      return { domain: headers.host, chain_id: 100, nonce, expiry: Math.floor(Date.now() / 1000) + 300 };
    }
    if (path === "/v1/auth/login") {
      seen.logins += 1;
      return { access_token: TOKEN, expires_in: 3600 };
    }
    if (path === "/v1/auth/logout") return {};
    if (path === "/v1/smart-account") {
      const eoa = query.get("eoa");
      seen.owners.push(eoa);
      const data = `0x8cb84e18${eoa.slice(2).toLowerCase().padStart(64, "0")}${"0".repeat(64)}`;
      const account = await chain.ask("eth_call", [{ to: FACTORY, data }, "latest"]);
      return { smart_account: `0x${account.slice(-40)}` };
    }
    if (path === "/v1/register") return { user_id: "local" };
    if (path === "/v1/billing/status") {
      return {
        tier: "free", free_writes_used: 0, free_writes_limit: 250, chain_id: 100,
        data_edge_address: DATA_EDGE, features: { max_candidate_pool: 250 },
      };
    }
    if (path === "/v1/subgraph") return { data: { facts: [] } };
    return null;
  }

  const server = createServer(async (request, response) => {
    const cors = {
      "access-control-allow-origin": request.headers.origin ?? "*",
      "access-control-allow-headers": "*, authorization",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    };
    if (request.method === "OPTIONS") return response.writeHead(204, cors).end();
    let text = "";
    for await (const part of request) text += part;
    const url = new URL(request.url, "http://127.0.0.1");
    const body = await answer(url.pathname, url.searchParams, JSON.parse(text || "null"), request.headers).catch((e) => {
      console.log(`[stand-in] ${url.pathname}: ${String(e.message).split("\n")[0]}`);
      return null;
    });
    response.writeHead(body ? 200 : 404, { ...cors, "content-type": "application/json" });
    response.end(JSON.stringify(body ?? { error: "not found" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}
