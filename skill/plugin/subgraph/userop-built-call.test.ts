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

import { submitFactOnChain, submitFactBatchOnChain, RETRY_WAIT } from './subgraph-store.js';
import { RecentWrites } from '../forget/recent-writes.js';
import { sendGuarded } from '../memory/forget-write-guard.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { signUserOp } from '../crypto/vault-crypto.js';

const core = await import('@totalreclaw/core');

// Public BIP-39 test vector.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
// The Smart Account of PHRASE's key (account-address-v1.json, first row).
const SENDER = '0x2c0cf74b2b76110708ca431796367779e3738250';
// A caller's address names the account in the relay header, never the sender.
const OTHER_WALLET = '0x1111111111111111111111111111111111111111';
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
  opts: { sponsor?: Record<string, unknown>; nonce?: unknown; sent?: any[]; aa25Once?: boolean; errors?: Record<string, string[]>; methods?: string[]; nextNonces?: unknown[]; price?: Record<string, unknown>; estimate?: Record<string, unknown>; beforeSend?: () => void; receiptLimitMs?: number; results?: any[] } = {},
) {
  const sent: any[] = opts.sent ?? [];
  const extra = more ? OTHER_VALUES : {};
  const price = { maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x3b9aca00' };
  const answers: Record<string, () => unknown> = {
    eth_getCode: () => (deployed ? '0x6001' : '0x'),
    eth_call: () => (opts.nextNonces?.length ? opts.nextNonces.shift() : 'nonce' in opts ? opts.nonce : '0x0'),
    pimlico_getUserOperationGasPrice: () => ({ fast: { ...price, ...extra, ...opts.price }, ...extra }),
    eth_estimateUserOperationGas: () => ({
      callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000', ...extra, ...opts.estimate,
    }),
    pm_sponsorUserOperation: () => opts.sponsor ?? { ...SPONSOR, ...extra },
    eth_getUserOperationReceipt: () => ({ success: true, receipt: { transactionHash: '0xabc' } }),
  };
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const req = JSON.parse(init!.body as string);
    let result: unknown;
    opts.methods?.push(req.method);
    const refusal = opts.errors?.[req.method]?.shift();
    if (refusal) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32500, message: refusal } }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (opts.receiptLimitMs && req.method === 'eth_getUserOperationReceipt') return new Promise<Response>(() => {});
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
      walletAddress: OTHER_WALLET,
      receiptLimitMs: opts.receiptLimitMs,
    };
    const stop = opts.beforeSend;
    const result = payloads.length === 1
      ? await submitFactOnChain(payloads[0], config, stop)
      : await submitFactBatchOnChain(payloads, config, { beforeSend: stop });
    opts.results?.push(result);
  } finally {
    globalThis.fetch = original;
  }
  return sent;
}

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString('hex')}`;
/** An encoded record: its owner (field 3) and a blob (field 4) that tells records apart. */
const record = (name: string, owner = SENDER) => Buffer.concat([
  Buffer.from([0x1a, owner.length]), Buffer.from(owner), Buffer.from([0x22, name.length]), Buffer.from(name),
]);
const ONE = [record('fact-one')];
const TWO = [record('fact-one'), record('fact-two')];

// A record that names another account than the key's is never sent: the owner
// that a gateway still holds after the recovery phrase changed.
for (const [path, payloads] of [['single', [record('a', OTHER_WALLET)]], ['batch', [record('a'), record('b', OTHER_WALLET)]]] as const) {
  const sent: any[] = [];
  const methods: string[] = [];
  const error = await write([...payloads], true, false, { sent, methods }).then(() => undefined, (e) => e as Error & { userOpNotSent?: boolean });
  check(/Restart the gateway/.test(error?.message ?? '') && error?.userOpNotSent === true, `${path}: another owner is refused, marked not sent`);
  check(sent.length === 0 && methods.length === 0, `${path}: nothing is asked or sent`);
}

// A forget can stop a write until the moment it is sent (#934).
for (const [path, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  const sent: any[] = [];
  const stopped = await write([...payloads], true, false, { sent, beforeSend: () => { throw new Error('stopped by a forget'); } })
    .then(() => false, (e) => /stopped by a forget/.test(String(e)));
  check(stopped && sent.length === 0, `${path}: beforeSend stops the send`);
  const results: any[] = [];
  await write([...payloads], true, false, { results });
  if (path === 'batch') check(results[0]?.stored?.length === payloads.length, 'batch: the result names what was stored');
}

// A relay that stops answering must not hold the write for hours.
for (const [path, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  const results: any[] = [];
  const started = Date.now();
  // A batch with nothing stored throws; a single write answers success=false.
  const failed = await write([...payloads], true, false, { receiptLimitMs: 3000, results })
    .then(() => results[0]?.success === false, () => true);
  check(failed && Date.now() - started < 10_000, `${path}: the wait for a receipt has a limit`);
}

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
async function refused(name: string, payloads: Buffer[], opts: { sponsor?: Record<string, unknown>; nonce?: unknown; price?: Record<string, unknown>; estimate?: Record<string, unknown> }, message: string) {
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

// The finished operation is checked, so a value from the gas price or the batch
// estimate is refused too when the sponsor answer does not set that field.
const without = (field: string) => Object.fromEntries(Object.entries(SPONSOR).filter(([k]) => k !== field));
const padded = (value: string) => `0x${value.padStart(64, '0')}`;

for (const [path, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  for (const field of ['maxFeePerGas', 'maxPriorityFeePerGas']) {
    for (const [label, sponsor] of [['missing', without(field)], ['null', { ...SPONSOR, [field]: null }]] as const) {
      for (const [bad, value] of [['without 0x', '1000'], ['above 128 bits', `0x1${'0'.repeat(32)}`], ['null', null]] as const) {
        await refused(`${path}, gas price ${field} ${bad}, sponsor field ${label}`, [...payloads], { sponsor, price: { [field]: value } }, NOT_SPONSORED);
      }
    }
  }
  await refused(`${path}, padded fee above 128 bits`, [...payloads], { sponsor: { ...SPONSOR, maxFeePerGas: padded(`1${'0'.repeat(32)}`) } }, NOT_SPONSORED);
  for (const [label, value] of [['of odd length', '0x1'], ['without 0x', '01'], ['not hex', '0xzz'], ['not a string', 5]] as const) {
    await refused(`${path}, paymasterData ${label}`, [...payloads], { sponsor: { ...SPONSOR, paymasterData: value } }, NOT_SPONSORED);
  }
  const fromPrice = await write([...payloads], true, false, { sponsor: without('maxFeePerGas') });
  check(fromPrice[0]?.maxFeePerGas === '0x3b9aca00', `${path}, fee from the gas price: used`);
  const fromSponsor = await write([...payloads], true, false, { sponsor: { ...SPONSOR, maxFeePerGas: padded('3b9aca01'), paymasterData: '0x' } });
  check(fromSponsor[0]?.maxFeePerGas === padded('3b9aca01'), `${path}, zero-padded number: used`);
  check(
    fromSponsor[0]?.signature === `0x${signUserOp(core.hashUserOp(JSON.stringify(fromSponsor[0]), ENTRY_POINT, BigInt(100)), eoa.private_key)}`,
    `${path}, zero-padded number: signed over what is sent`,
  );
}

for (const field of ['callGasLimit', 'verificationGasLimit', 'preVerificationGas']) {
  for (const [label, sponsor] of [['missing', without(field)], ['null', { ...SPONSOR, [field]: null }]] as const) {
    await refused(`batch, estimate ${field} without 0x, sponsor field ${label}`, [...TWO], { sponsor, estimate: { [field]: '1000' } }, NOT_SPONSORED);
  }
}

RETRY_WAIT.ms = 1;

// AA10 and AA20 (#1060): tried again only when no send was made.
for (const code of ['AA10 sender already constructed', 'AA20 account not deployed']) {
  for (const [size, payloads] of [['single', ONE], ['batch', TWO]] as const) {
    const sent = await write([...payloads], true, false, { errors: { pm_sponsorUserOperation: [code] } });
    check(sent.length === 1, `${size}: ${code} from the sponsor: built again and sent once`);

    const methods: string[] = [];
    let error = '';
    try {
      await write([...payloads], true, false, { methods, beforeSend: () => {}, errors: { eth_sendUserOperation: [code] } });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    check(error.includes(code), `${size}: ${code} from the send: the caller gets the refusal`);
    check(methods.filter((m) => m === 'eth_sendUserOperation').length === 1, `${size}: ${code} from the send: not sent again`);
  }
}

// The second try asks the caller again right before its only send.
{
  const sent: any[] = [];
  let asked = 0;
  let error = '';
  try {
    await write([...ONE], true, false, {
      sent,
      errors: { pm_sponsorUserOperation: ['AA10 sender already constructed'] },
      beforeSend: () => { asked++; throw new Error('forgotten meanwhile'); },
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  check(error === 'forgotten meanwhile' && asked === 1 && sent.length === 0, 'a forget before the second try stops it');
}

// A forget between a refused send and the second try, through the real save
// path (`sendGuarded`, which wraps the check before each send).
const AA25 = 'AA25 invalid account nonce';
async function forgetAfterRefusal(rows: number, answers: string[], victim: string) {
  const cache = new RecentWrites();
  const methods: string[] = [];
  const sends = () => methods.filter((m) => m === 'eth_sendUserOperation').length;
  let blocked: Set<string> | undefined;
  methods.push = (...seen: string[]) => {
    if (seen[0] === 'eth_sendUserOperation' && sends() === answers.length - 1) {
      setTimeout(() => { blocked = cache.blockUnsent('0xabc', [victim]); }, 40);
    }
    return Array.prototype.push.apply(methods, seen);
  };
  const written = Array.from({ length: rows }, (_, i) => ({ id: `row${i}`, encryptedBlob: 'aa', decayScore: 1, timestamp: '2026-01-02T03:04:05.000Z' }));
  const payloads = written.map((row) => record(row.id));
  const guard: any = {
    recheck: (p: any[], k: any[], w: any[], stopped: (id: string) => boolean) => {
      for (let i = w.length - 1; i >= 0; i--) if (stopped(w[i].id)) { w.splice(i, 1); p.splice(i, 1); k.splice(i, 1); }
    },
    stale: () => false,
    settle: () => ({ payloads: [], kinds: [], records: [] }),
  };
  const sent: any[] = [];
  RETRY_WAIT.ms = 200;
  await sendGuarded({
    guard, cache, owner: '0xabc', payloads, written, kinds: payloads.map(() => 'fact'),
    submit: (beforeSend) => write([...payloads], true, false, { methods, sent, beforeSend, errors: { eth_sendUserOperation: [...answers] } })
      .then(() => ({ success: true, batchSize: payloads.length, txHash: '0xabc' })),
  });
  RETRY_WAIT.ms = 1;
  return { blocked: !!blocked?.has(victim), sends: sends(), stored: payloads.map((p) => p.subarray(SENDER.length + 4).toString()) };
}

{
  const one = await forgetAfterRefusal(1, [AA25], 'row0');
  check(one.blocked && one.sends === 1 && one.stored.length === 0, `AA25, one row: the forget stops the second try (${JSON.stringify(one)})`);
  const two = await forgetAfterRefusal(2, [AA25], 'row0');
  check(two.blocked && two.stored.join() === 'row1', `AA25, two rows: only the other one is saved (${JSON.stringify(two)})`);
  // The first UserOp landed: a refusal of the second must not release its rows.
  const landed = await forgetAfterRefusal(40, ['', AA25], 'row0');
  check(!landed.blocked, 'AA25 on a second UserOp: a saved row is not taken for one that never left');
}

// Refused at the send, then refused again before the second send: one send, one
// refusal. A save of several UserOps: what a forget knows afterwards.
for (const [name, rows, sendAnswers] of [
  ['40 rows, the first UserOp fails', 40, [AA25]],
  ['70 rows, the first fails and the third is refused once', 70, [AA25, '', AA25]],
] as const) {
  const cache = new RecentWrites();
  const methods: string[] = [];
  let releasedAfterStore = false;
  const unmarkSent = cache.unmarkSent.bind(cache);
  cache.unmarkSent = (owner: string, ids: string[]) => {
    // The second send is the first that is accepted.
    if (methods.filter((m) => m === 'eth_sendUserOperation').length > 1) releasedAfterStore = true;
    unmarkSent(owner, ids);
  };
  const written = Array.from({ length: rows }, (_, i) => ({ id: `row${i}`, encryptedBlob: 'aa', decayScore: 1, timestamp: '2026-01-02T03:04:05.000Z' }));
  const payloads = written.map((row) => record(row.id));
  const results: any[] = [];
  await sendGuarded({
    guard: { recheck: () => {}, stale: () => false, settle: () => ({ payloads: [], kinds: [], records: [] }) } as any,
    cache, owner: '0xabc', payloads, written, kinds: payloads.map(() => 'fact'),
    submit: (beforeSend) => write([...payloads], true, false, {
      methods, results, beforeSend,
      errors: { eth_sendUserOperation: [...sendAnswers], pm_sponsorUserOperation: ['', AA25] },
    }).then(() => results[0]),
  });
  check(cache.pendingFor('0xabc').length > 0, `${name}: a forget still knows the rows that may be stored`);
  check(!releasedAfterStore, `${name}: nothing is released once a UserOp is stored`);
}

// "Already being processed": the operation is with the bundler. Not sent again,
// and not reported as never written.
for (const [size, payloads] of [['single', ONE], ['batch', TWO]] as const) {
  const methods: string[] = [];
  let error: unknown;
  await write([...payloads], true, false, { methods, beforeSend: () => {}, errors: { eth_sendUserOperation: ['User operation already being processed'] } })
    .catch((err) => { error = err; });
  check(methods.filter((m) => m === 'eth_sendUserOperation').length === 1, `${size}: already being processed: not sent again`);
  check(submitOutcome(error) === 'unknown', `${size}: already being processed: may have landed`);
}

// A removal passes no check of its own, so it is tried again after AA10 also from the send.
{
  const methods: string[] = [];
  await write([...ONE], true, false, { methods, errors: { eth_sendUserOperation: ['AA10 sender already constructed'] } });
  check(methods.filter((m) => m === 'eth_sendUserOperation').length === 2, 'no check before the send: AA10 from the send is tried again');
}

// A batch refused with the code inside a simulation text is not split.
for (const code of ['AA10 sender already constructed', 'AA20 account not deployed']) {
  const methods: string[] = [];
  await write([...TWO], true, false, {
    methods, beforeSend: () => {},
    errors: { eth_sendUserOperation: [`UserOperation reverted during simulation with reason: ${code}`] },
  }).catch(() => {});
  check(methods.filter((m) => m === 'eth_sendUserOperation').length === 1, `batch, ${code.slice(0, 4)} in a simulation text: not split and sent again`);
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
