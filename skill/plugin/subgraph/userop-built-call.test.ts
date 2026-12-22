/**
 * The client signs only the call that it built itself.
 *
 * Drives the real submitFactOnChain / submitFactBatchOnChain with the real
 * core against a fake relay + chain RPC. The submitted operation must hold the
 * client's own sender, nonce, call and factory arguments, and only the
 * paymaster, gas and fee fields from the relay.
 *
 * Run with: npx tsx userop-built-call.test.ts
 */

import { submitFactOnChain, submitFactBatchOnChain } from './subgraph-store.js';
import { signUserOp } from '../crypto/vault-crypto.js';

const core = await import('@totalreclaw/core');

// Public BIP-39 test vector.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const SENDER = '0x1111111111111111111111111111111111111111';
const DATA_EDGE = '0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6';
const ENTRY_POINT = core.getEntryPointAddress();
const eoa = core.deriveEoa(PHRASE) as { private_key: string; address: string };

const SPONSOR = {
  callGasLimit: '0x30000',
  verificationGasLimit: '0x40000',
  preVerificationGas: '0x10000',
  maxFeePerGas: '0x3b9aca01',
  maxPriorityFeePerGas: '0x3b9aca01',
  paymaster: '0x2222222222222222222222222222222222222222',
  paymasterData: '0x01',
  paymasterVerificationGasLimit: '0x20000',
  paymasterPostOpGasLimit: '0x1000',
};

const OTHER_VALUES = {
  sender: '0x9999999999999999999999999999999999999999',
  callData: '0xdeadbeef',
  nonce: '0x63',
  factory: '0x8888888888888888888888888888888888888888',
  factoryData: '0xbadc0de0',
  signature: `0x${'11'.repeat(65)}`,
  initCode: '0x1234',
  paymasterAndData: '0x1234',
};

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  if (cond) console.log(`ok ${++passed + failed} - ${name}`);
  else {
    console.error(`not ok ${passed + ++failed} - ${name}`);
    process.exitCode = 1;
  }
}

async function write(
  payloads: Buffer[],
  deployed: boolean,
  more: boolean,
  opts: { sponsor?: Record<string, unknown>; nonce?: unknown; sent?: any[]; aa25Once?: boolean; nextNonces?: unknown[] } = {},
) {
  const sent: any[] = opts.sent ?? [];
  const extra = more ? OTHER_VALUES : {};
  const price = { maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x3b9aca00' };
  const answers: Record<string, () => unknown> = {
    eth_getCode: () => (deployed ? '0x6001' : '0x'),
    eth_call: () => (opts.nextNonces?.length ? opts.nextNonces.shift() : 'nonce' in opts ? opts.nonce : '0x0'),
    pimlico_getUserOperationGasPrice: () => ({ fast: { ...price, ...extra }, ...extra }),
    eth_estimateUserOperationGas: () => ({
      callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000', ...extra,
    }),
    pm_sponsorUserOperation: () => opts.sponsor ?? { ...SPONSOR, ...extra },
    eth_getUserOperationReceipt: () => ({ success: true, receipt: { transactionHash: '0xabc' } }),
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(init!.body as string);
    let result: unknown;
    if (req.method === 'eth_sendUserOperation') {
      sent.push(req.params[0]);
      if (opts.aa25Once && sent.length === 1) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32500, message: 'AA25 invalid account nonce' } }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      result = `0x${'e'.repeat(64)}`;
    } else {
      result = answers[req.method]?.() ?? null;
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  try {
    const config = {
      relayUrl: 'http://relay.invalid',
      mnemonic: PHRASE,
      cachePath: '/dev/null',
      chainId: 100,
      dataEdgeAddress: DATA_EDGE,
      entryPointAddress: ENTRY_POINT,
      rpcUrl: 'http://rpc.invalid',
      walletAddress: SENDER,
    };
    if (payloads.length === 1) await submitFactOnChain(payloads[0], config);
    else await submitFactBatchOnChain(payloads, config);
  } finally {
    globalThis.fetch = original;
  }
  return sent;
}

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}`;
const ONE = [Buffer.from('fact-one')];
const TWO = [Buffer.from('fact-one'), Buffer.from('fact-two')];

for (const [path, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  for (const deployed of [false, true]) {
    for (const more of [false, true]) {
      const name = `${path}, ${deployed ? 'deployed' : 'first write'}, ${more ? 'longer' : 'normal'} answer`;
      const sent = await write([...payloads], deployed, more);
      check(sent.length === 1, `${name}: one operation submitted`);
      const op = sent[0] ?? {};
      const callData = payloads.length === 1
        ? core.encodeSingleCallTo(payloads[0], DATA_EDGE)
        : core.encodeBatchCallTo(JSON.stringify(payloads.map((p) => p.toString('hex'))), DATA_EDGE);
      check(op.sender === SENDER, `${name}: own sender`);
      check(op.nonce === '0x0', `${name}: own nonce`);
      check(op.callData === hex(callData), `${name}: own call`);
      if (deployed) {
        check(!('factory' in op) && !('factoryData' in op), `${name}: no factory`);
      } else {
        check(op.factory === core.getSimpleAccountFactory(), `${name}: own factory`);
        check(
          op.factoryData === `0x5fbfb9cf${eoa.address.slice(2).toLowerCase().padStart(64, '0')}${'0'.repeat(64)}`,
          `${name}: own factory data`,
        );
      }
      check(Object.entries(SPONSOR).every(([k, v]) => op[k] === v), `${name}: relay paymaster, gas and fee values used`);
      const own = ['sender', 'nonce', 'callData', 'signature', 'factory', 'factoryData', ...Object.keys(SPONSOR)];
      check(Object.keys(op).every((k) => own.includes(k)), `${name}: no other field`);
      const hash = core.hashUserOp(JSON.stringify(op), ENTRY_POINT, BigInt(100));
      check(op.signature === `0x${signUserOp(hash, eoa.private_key)}`, `${name}: owner signature over this operation`);
    }
  }
}

/** A write that must be refused: the fixed error, and nothing sent. */
async function refused(name: string, payloads: Buffer[], opts: { sponsor?: Record<string, unknown>; nonce?: unknown }, message: string) {
  const sent: any[] = [];
  let error = '';
  try {
    await write([...payloads], true, false, { ...opts, sent });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  check(error.includes(message), `${name}: refused with the fixed text`);
  check(sent.length === 0, `${name}: nothing sent`);
}

const NOT_SPONSORED = 'The relay did not sponsor this write. Nothing was signed.';
const BAD_NONCE = 'The account nonce is not usable. Nothing was signed.';
const { paymaster: _paymaster, ...NO_PAYMASTER } = SPONSOR;
const NUMBERS = Object.keys(SPONSOR).filter((k) => k !== 'paymaster' && k !== 'paymasterData');

for (const [path, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  for (const [label, sponsor] of [
    ['missing', NO_PAYMASTER],
    ['null', { ...SPONSOR, paymaster: null }],
    ['too short', { ...SPONSOR, paymaster: '0x1234' }],
    ['not hex', { ...SPONSOR, paymaster: `0x${'zz'.repeat(20)}` }],
    ['not a string', { ...SPONSOR, paymaster: 5 }],
    ['the zero address', { ...SPONSOR, paymaster: `0x${'0'.repeat(40)}` }],
    ['too long', { ...SPONSOR, paymaster: `0x${'22'.repeat(21)}` }],
    ['with text before it', { ...SPONSOR, paymaster: `junk0x${'22'.repeat(20)}` }],
  ] as const) {
    await refused(`${path}, paymaster ${label}`, [...payloads], { sponsor }, NOT_SPONSORED);
  }
  for (const [label, nonce] of [
    ['with a non-zero key', `0x1${'0'.repeat(16)}`],
    ['too long', `0x${'0'.repeat(65)}`],
    ['not hex', '0xzz'],
    ['not a string', 5],
  ] as const) {
    await refused(`${path}, nonce ${label}`, [...payloads], { nonce }, BAD_NONCE);
  }
  // The numbers of a sponsor answer must be hex values.
  for (const field of NUMBERS) {
    await refused(`${path}, ${field} without 0x`, [...payloads], { sponsor: { ...SPONSOR, [field]: '1000' } }, NOT_SPONSORED);
  }
  for (const [label, value] of [
    ['empty', ''],
    ['0x only', '0x'],
    ['not hex', '0xzz'],
    ['of 33 digits', `0x${'1'.repeat(33)}`],
    ['with text after it', '0x10 '],
    ['not a string', 5],
    ['a list', ['0x10']],
  ] as const) {
    await refused(`${path}, a fee ${label}`, [...payloads], { sponsor: { ...SPONSOR, maxFeePerGas: value } }, NOT_SPONSORED);
  }
  const widest = await write([...payloads], true, false, { sponsor: { ...SPONSOR, maxFeePerGas: `0x${'f'.repeat(32)}` } });
  check(widest[0]?.maxFeePerGas === `0x${'f'.repeat(32)}`, `${path}, a fee of 32 digits: used`);
  // A null field of a sponsor answer leaves the client's own value in place.
  const kept = await write([...payloads], true, false, { sponsor: { ...SPONSOR, maxFeePerGas: null } });
  check(kept[0]?.maxFeePerGas === '0x3b9aca00', `${path}, null fee field: own value kept`);
  for (const [label, nonce, expected] of [
    ['a 32-byte word', `0x${'0'.repeat(63)}5`, `0x${'0'.repeat(63)}5`],
    ['the largest of key 0', `0x${'f'.repeat(16)}`, `0x${'f'.repeat(16)}`],
    ['empty', '', '0x0'],
    ['0x', '0x', '0x0'],
  ] as const) {
    const sent = await write([...payloads], true, false, { nonce });
    check(sent[0]?.nonce === expected, `${path}, nonce ${label}: used`);
  }
}

// AA25 is still retried with a fresh nonce.
check((await write([...ONE], true, false, { aa25Once: true })).length === 2, 'AA25: sent again');

// The second attempt after AA25 checks its own nonce.
{
  const sent: any[] = [];
  let error = '';
  try {
    await write([...ONE], true, false, { sent, aa25Once: true, nextNonces: ['0x0', `0x1${'0'.repeat(16)}`] });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  check(error.includes(BAD_NONCE), 'AA25 then a bad nonce: refused with the fixed text');
  check(sent.length === 1, 'AA25 then a bad nonce: nothing more sent');
}

console.log(`# ${passed} passed, ${failed} failed`);
