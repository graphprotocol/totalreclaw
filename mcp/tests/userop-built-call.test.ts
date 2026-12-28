/**
 * The client signs only the call that it built itself.
 *
 * A fake relay (and chain RPC) behind `fetch` answers every JSON-RPC method the
 * write path uses. The submitted operation must hold the client's own sender,
 * nonce, call and factory arguments, signed by the owner, whatever else the
 * paymaster and gas answers carry.
 */
import { decodeFunctionData, encodeAbiParameters, parseAbi, recoverAddress, toHex, type Hex } from 'viem';
import { entryPoint07Address, getUserOperationHash } from 'viem/account-abstraction';
import { mnemonicToAccount } from 'viem/accounts';
import { submitFactBatchOnChain, submitFactOnChain, getSubgraphConfig } from '../src/subgraph/store';
import { encodeFactProtobufKeyed } from './helpers/keyed-fixture';
import { submitOutcome } from '../src/forget/submit-outcome';
import { RecentWrites, submitTracked } from '../src/subgraph/recent-writes';
import { DEPLOY_WAIT, deployRefusal, resetDeployState } from '../src/subgraph/deploy-state';
import { isQuotaExceededError, shortErrorMessage } from '../src/tools/write-errors';
import { accountAddressOf } from '../src/smart-account-address';
import { RelayLogin } from '../src/relay-login';

// Public BIP-39 test vector.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const DATA_EDGE = '0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6';
/** The account of `PHRASE`'s key (core's fixture). */
const SENDER = '0x2c0cf74b2b76110708ca431796367779e3738250';
const FACTORY = '0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985';
const PAYMASTER = '0x2222222222222222222222222222222222222222';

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

const PAYMASTER_AND_GAS_METHODS = [
  'pm_getPaymasterStubData',
  'pm_getPaymasterData',
  'eth_estimateUserOperationGas',
  'pimlico_getUserOperationGasPrice',
];

interface Relay {
  deployed: boolean;
  extra: boolean;
  /** Paymaster stub without gas limits, so the client asks for an estimate. */
  estimate?: boolean;
  /** Paymaster stub marked final, so no second paymaster call follows. */
  final?: boolean;
  /** Replaces the paymaster fields of the paymaster answers. */
  paymaster?: Record<string, unknown>;
  /** Replaces gas values of the paymaster answers, or fees of the price answer. */
  gas?: Record<string, string>;
  fees?: Record<string, string>;
  methods: string[];
  sent: any[];
  /** This method is answered 429 with a Retry-After of one hour. */
  busy?: string;
  /** Answers to the sends of the operation, one per try: a status with a Retry-After of one hour, or no answer. */
  sendTries?: Array<429 | 502 | 503 | 'lost' | 'timeout'>;
  /** Answers per method, one per request: a status and its Retry-After, or `'none'` for no receipt yet. */
  answers?: Record<string, Array<[number, string] | 'none'>>;
  /** Body of the answers of `answers`. */
  body?: string;
  /** JSON-RPC errors per method, one per request; `null` answers as usual. */
  errors?: Record<string, Array<string | null>>;
  /** The receipt says the inner call reverted. */
  reverted?: boolean;
}

const nonceAnswer = (key: bigint): bigint => (key << 64n) | (key === 0n ? 5n : 0n);
const sequence = (op: any): bigint => BigInt(op.nonce) & ((1n << 64n) - 1n);

function relayFetch(relay: Relay) {
  const gas = {
    callGasLimit: '0x30000',
    verificationGasLimit: '0x40000',
    preVerificationGas: '0x10000',
    paymasterVerificationGasLimit: '0x20000',
    paymasterPostOpGasLimit: '0x1000',
    ...relay.gas,
  };
  const paymaster = relay.paymaster ?? { paymaster: PAYMASTER, paymasterData: '0x01' };
  const price = { maxFeePerGas: '0x3b9aca00', maxPriorityFeePerGas: '0x3b9aca00', ...relay.fees };

  const result = (method: string, params: any[]): unknown => {
    switch (method) {
      case 'eth_getCode':
        return relay.deployed ? '0x6001' : '0x';
      case 'eth_call':
        // No `to`: the sender-address helper, which must not be asked: it
        // answers another account here. With `to`: EntryPoint.getNonce.
        // A new key has sequence 0. Key 0 has a used one that a late node still counts.
        return params[0].to
          ? toHex(nonceAnswer(BigInt(`0x${params[0].data.slice(-64)}`)), { size: 32 })
          : encodeAbiParameters([{ type: 'address' }], [OTHER_VALUES.sender as `0x${string}`]);
      case 'pimlico_getUserOperationGasPrice': return { slow: price, standard: price, fast: price };
      case 'pm_getPaymasterStubData':
        if (relay.final) return { ...paymaster, ...gas, isFinal: true };
        return relay.estimate ? paymaster : { ...paymaster, ...gas };
      case 'pm_getPaymasterData': return { ...paymaster, ...gas };
      case 'eth_estimateUserOperationGas': return gas;
      case 'eth_sendUserOperation':
        relay.sent.push(params[0]);
        return `0x${'ab'.repeat(32)}`;
      case 'eth_getUserOperationReceipt':
        return {
          userOpHash: params[0], success: !relay.reverted, sender: SENDER, nonce: '0x0',
          actualGasCost: '0x1', actualGasUsed: '0x1', entryPoint: entryPoint07Address, logs: [],
          receipt: { transactionHash: `0x${'cd'.repeat(32)}`, status: '0x1', logs: [] },
        };
      default: throw new Error(`fake relay: unexpected method ${method}`);
    }
  };

  return async (_url: unknown, init: { body: string }) => {
    const req = JSON.parse(init.body);
    relay.methods.push(req.method);
    const next = relay.answers?.[req.method]?.shift();
    if (next === 'none') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (next !== undefined) {
      return new Response(relay.body ?? '{}', { status: next[0], headers: { 'Retry-After': next[1] } });
    }
    const tried = req.method === 'eth_sendUserOperation' ? relay.sendTries?.shift() : undefined;
    if (tried === 'lost') throw new TypeError('fetch failed');
    if (tried === 'timeout') throw new DOMException('This operation was aborted', 'AbortError');
    if (tried !== undefined) {
      const headers: Record<string, string> = tried === 502 ? {} : { 'Retry-After': '3600' };
      return new Response('{}', { status: tried, headers });
    }
    if (req.method === relay.busy) {
      return new Response('{"error":"rate limited"}', { status: 429, headers: { 'Retry-After': '3600' } });
    }
    const refusal = relay.errors?.[req.method]?.shift();
    if (refusal) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32500, message: refusal } }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    let value = result(req.method, req.params) as any;
    if (relay.extra && PAYMASTER_AND_GAS_METHODS.includes(req.method)) {
      value = { ...value, ...OTHER_VALUES };
      if (req.method === 'pimlico_getUserOperationGasPrice') {
        value.fast = { ...value.fast, ...OTHER_VALUES };
      }
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: value }), {
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

const EXECUTE = parseAbi([
  'function execute(address dest, uint256 value, bytes func)',
  'function executeBatch(address[] dest, uint256[] value, bytes[] func)',
]);

const realFetch = global.fetch;
const waits = { ...DEPLOY_WAIT };
beforeEach(() => {
  resetDeployState();
  DEPLOY_WAIT.settleMs = 1;
});
afterAll(() => { Object.assign(DEPLOY_WAIT, waits); });
afterAll(() => { global.fetch = realFetch; });

async function write(payloads: Buffer[], opts: { deployed: boolean; extra: boolean; estimate?: boolean; final?: boolean; paymaster?: Record<string, unknown>; gas?: Record<string, string>; fees?: Record<string, string>; sent?: any[] }) {
  const relay: Relay = { ...opts, methods: [], sent: opts.sent ?? [] };
  global.fetch = relayFetch(relay) as unknown as typeof fetch;
  const config = {
    ...getSubgraphConfig(),
    relayUrl: 'http://relay.invalid',
    mnemonic: PHRASE,
    chainId: 100,
    dataEdgeAddress: DATA_EDGE,
    entryPointAddress: entryPoint07Address,
  };
  if (payloads.length === 1) await submitFactOnChain(payloads[0], config);
  else await submitFactBatchOnChain(payloads, config);
  expect(relay.sent).toHaveLength(1);
  return { op: relay.sent[0], relay };
}

async function expectOwnCall(op: any, payloads: Buffer[], deployed: boolean) {
  expect(op.sender.toLowerCase()).toBe(SENDER);
  expect(sequence(op)).toBe(0n);
  const decoded = decodeFunctionData({ abi: EXECUTE, data: op.callData });
  const sent = payloads.map((p) => `0x${p.toString('hex')}`);
  if (payloads.length === 1) {
    expect(decoded.args).toEqual([DATA_EDGE, 0n, sent[0]]);
  } else {
    expect(decoded.args).toEqual([payloads.map(() => DATA_EDGE), payloads.map(() => 0n), sent]);
  }
  const keys = [
    'sender', 'nonce', 'callData', 'signature',
    'callGasLimit', 'verificationGasLimit', 'preVerificationGas', 'maxFeePerGas', 'maxPriorityFeePerGas',
    'paymaster', 'paymasterData', 'paymasterVerificationGasLimit', 'paymasterPostOpGasLimit',
    ...(deployed ? [] : ['factory', 'factoryData']),
  ];
  expect(Object.keys(op).sort()).toEqual(keys.sort());
  if (!deployed) {
    expect(op.factory).toBe(FACTORY);
    // createAccount(owner, salt 0)
    const owner = mnemonicToAccount(PHRASE).address.slice(2).toLowerCase();
    expect(op.factoryData.toLowerCase()).toBe(`0x5fbfb9cf${owner.padStart(64, '0')}${'0'.repeat(64)}`);
  }
  // The signature is the owner's, over exactly this operation.
  const big = (v?: Hex) => (v === undefined ? undefined : BigInt(v));
  const hash = getUserOperationHash({
    chainId: 100,
    entryPointAddress: entryPoint07Address,
    entryPointVersion: '0.7',
    userOperation: {
      ...op,
      nonce: BigInt(op.nonce),
      callGasLimit: big(op.callGasLimit)!,
      verificationGasLimit: big(op.verificationGasLimit)!,
      preVerificationGas: big(op.preVerificationGas)!,
      maxFeePerGas: big(op.maxFeePerGas)!,
      maxPriorityFeePerGas: big(op.maxPriorityFeePerGas)!,
      paymasterVerificationGasLimit: big(op.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: big(op.paymasterPostOpGasLimit),
      signature: undefined,
    },
  });
  // SimpleAccount signs the hash as an EIP-191 message.
  const digest = (await import('viem')).hashMessage({ raw: hash });
  expect(await recoverAddress({ hash: digest, signature: op.signature })).toBe(
    mnemonicToAccount(PHRASE).address,
  );
}

/** A record that names `owner`; the client sends only records that name its own account. */
const record = (id: string, owner: string = SENDER) =>
  encodeFactProtobufKeyed({
    id, timestamp: '2026-01-01T00:00:00.000Z', owner, encryptedBlob: 'ab', blindIndices: [],
    decayScore: 0.5, source: 's', contentFp: '', agentId: 'a',
  });
const ONE = [record('fact-one')];
const TWO = [record('fact-one'), record('fact-two')];

test.each([
  ['single', [record('fact-one', OTHER_VALUES.sender)]],
  ['single, no owner to read', [Buffer.from('fact-one')]],
  ['batch with one other owner', [record('fact-one'), record('fact-two', mnemonicToAccount(PHRASE).address)]],
])('a record that does not name the sender is not sent (%s)', async (_name, payloads) => {
  const sent: any[] = [];
  const error = await write(payloads, { deployed: true, extra: false, sent }).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect((error as Error).name).toBe('RecordOwnerError');
  expect(submitOutcome(error)).toBe('refused');
  expect(sent).toHaveLength(0);
});

describe.each([
  ['single, first write', ONE, false],
  ['single, deployed account', ONE, true],
  ['batch, first write', TWO, false],
  ['batch, deployed account', TWO, true],
])('%s', (_name, payloads, deployed) => {
  test.each([['a normal answer', false], ['an answer with more fields', true]])(
    '%s: the signed operation is the one the client built',
    async (_label, extra) => {
      const { op, relay } = await write(payloads as Buffer[], { deployed: deployed as boolean, extra: extra as boolean });
      await expectOwnCall(op, payloads as Buffer[], deployed as boolean);
      expect(relay.methods).toContain('pm_getPaymasterStubData');
      expect(op.paymaster.toLowerCase()).toBe(PAYMASTER);
    },
  );
});

test('the signed operation is as built when gas comes from an estimate', async () => {
  const { op, relay } = await write(ONE, { deployed: false, extra: true, estimate: true });
  expect(relay.methods).toContain('eth_estimateUserOperationGas');
  expect(relay.methods).toContain('pm_getPaymasterData');
  await expectOwnCall(op, ONE, false);
});

test('the signed operation is as built when the paymaster stub is final', async () => {
  const { op, relay } = await write(ONE, { deployed: false, extra: true, final: true });
  expect(relay.methods).not.toContain('pm_getPaymasterData');
  await expectOwnCall(op, ONE, false);
});

const NOT_SPONSORED = 'The relay did not sponsor this write. Nothing was signed.';

describe.each([
  ['single, first write', ONE, false],
  ['single, deployed account', ONE, true],
  ['batch, first write', TWO, false],
  ['batch, deployed account', TWO, true],
])('%s without a paymaster', (_name, payloads, deployed) => {
  test.each([
    ['missing', { paymasterData: '0x01' }],
    ['null', { paymaster: null }],
    ['too short', { paymaster: '0x1234' }],
    ['not hex', { paymaster: `0x${'zz'.repeat(20)}` }],
    ['the zero address', { paymaster: `0x${'0'.repeat(40)}` }],
    ['too long', { paymaster: `0x${'22'.repeat(21)}` }],
    ['with text before it', { paymaster: `junk0x${'22'.repeat(20)}` }],
  ])('paymaster %s: nothing is signed or sent', async (_label, paymaster) => {
    for (const stub of [{}, { estimate: true }, { final: true }]) {
      const sent: any[] = [];
      await expect(
        write(payloads as Buffer[], { deployed: deployed as boolean, extra: false, paymaster, sent, ...stub }),
      ).rejects.toThrow(NOT_SPONSORED);
      expect(sent).toEqual([]);
    }
  });
});

describe('a number above 128 bits', () => {
  const big = `0x1${'0'.repeat(32)}`; // 33 digits
  test.each([
    ['callGasLimit', 'gas'],
    ['verificationGasLimit', 'gas'],
    ['preVerificationGas', 'gas'],
    ['paymasterVerificationGasLimit', 'gas'],
    ['paymasterPostOpGasLimit', 'gas'],
    ['maxFeePerGas', 'fees'],
    ['maxPriorityFeePerGas', 'fees'],
  ])('%s: nothing is signed or sent', async (field, from) => {
    const sent: any[] = [];
    await expect(
      write(ONE, { deployed: true, extra: false, sent, [from]: { [field]: big } }),
    ).rejects.toThrow(NOT_SPONSORED);
    expect(sent).toEqual([]);
  });

  test('a fee of 32 digits is signed and sent as it is', async () => {
    const widest = `0x${'f'.repeat(32)}`;
    const { op } = await write(ONE, { deployed: true, extra: false, fees: { maxFeePerGas: widest } });
    expect(op.maxFeePerGas).toBe(widest);
    await expectOwnCall(op, ONE, true);
  });
});

// The relay's rate limit can ask for an hour. The write does not sit it out.
describe('a long Retry-After', () => {
  test.each([
    ['single', ONE, 'eth_sendUserOperation'],
    ['batch', TWO, 'eth_sendUserOperation'],
    ['batch, before the send', TWO, 'pm_getPaymasterStubData'],
    ['batch, a chain read', TWO, 'eth_call'],
    ['single, a chain read', ONE, 'eth_getCode'],
  ])('%s: one request, then "busy, nothing was sent"', async (_name, payloads, method) => {
    const relay: Relay = { deployed: true, extra: false, methods: [], sent: [], busy: method };
    global.fetch = relayFetch(relay) as unknown as typeof fetch;
    const config = {
      ...getSubgraphConfig(),
      relayUrl: 'http://relay.invalid',
      mnemonic: PHRASE,
      chainId: 100,
      dataEdgeAddress: DATA_EDGE,
      entryPointAddress: entryPoint07Address,
    };
    const send = payloads.length === 1
      ? submitFactOnChain(payloads[0], config)
      : submitFactBatchOnChain(payloads, config);
    const err = await send.then(() => null, (e: unknown) => e);
    expect(submitOutcome(err)).toBe('refused');
    expect(shortErrorMessage(err)).toBe('The service is busy. Nothing was sent. Try again in about 60 minutes.');
    expect(relay.methods.filter((m) => m === method)).toHaveLength(1);
    expect(relay.sent).toHaveLength(0);
  });
});

// A 429 says the request was not taken. Other answers, or none, do not.
describe('the send of an operation that may have arrived', () => {
  const run = async (payloads: Buffer[], sendTries: NonNullable<Relay['sendTries']>) => {
    const relay: Relay = { deployed: true, extra: false, methods: [], sent: [], sendTries };
    global.fetch = relayFetch(relay) as unknown as typeof fetch;
    const config = {
      ...getSubgraphConfig(),
      relayUrl: 'http://relay.invalid',
      mnemonic: PHRASE,
      chainId: 100,
      dataEdgeAddress: DATA_EDGE,
      entryPointAddress: entryPoint07Address,
    };
    const send = payloads.length === 1
      ? submitFactOnChain(payloads[0], config)
      : submitFactBatchOnChain(payloads, config);
    const err = await send.then(() => null, (e: unknown) => e);
    return { err, sends: relay.methods.filter((m) => m === 'eth_sendUserOperation').length };
  };
  const UNCONFIRMED = 'The service is busy and the write was not confirmed. Check again in about 60 minutes.';

  test.each([['single', ONE], ['batch', TWO]])('%s: a 503 with Retry-After on the send', async (_name, payloads) => {
    const { err, sends } = await run(payloads, [503]);
    expect(sends).toBe(1);
    expect(submitOutcome(err)).toBe('unknown');
    expect(shortErrorMessage(err)).toBe(UNCONFIRMED);
  });

  // viem sends an operation once (`retryCount: 0`), so no later 429 can cover
  // for a try that may have arrived. A viem that resends would fail here.
  test.each(['timeout', 'lost', 502] as const)('%s on the send: not sent again, not confirmed', async (first) => {
    const { err, sends } = await run(TWO, [first, 429]);
    expect(sends).toBe(1);
    expect(submitOutcome(err)).toBe('unknown');
    expect(shortErrorMessage(err)).not.toContain('Nothing was sent');
  });
});

// The operation is accepted, and viem ends the wait for its receipt after 120 s.
// The 30 s of a write do not apply to it.
describe('a busy answer while waiting for the receipt', () => {
  afterEach(() => { jest.useRealTimers(); });
  const RECEIPT = 'eth_getUserOperationReceipt';

  const settle = async (answers: NonNullable<Relay['answers']>, body?: string) => {
    jest.useFakeTimers();
    const relay: Relay = { deployed: true, extra: false, methods: [], sent: [], answers, body };
    global.fetch = relayFetch(relay) as unknown as typeof fetch;
    const config = {
      ...getSubgraphConfig(),
      relayUrl: 'http://relay.invalid',
      mnemonic: PHRASE,
      chainId: 100,
      dataEdgeAddress: DATA_EDGE,
      entryPointAddress: entryPoint07Address,
    };
    let result: unknown;
    void submitFactBatchOnChain(TWO, config).then(
      (r) => { result = r; },
      (e: unknown) => { result = e; },
    );
    for (let s = 0; s < 300 && result === undefined; s++) await jest.advanceTimersByTimeAsync(1000);
    return { result, relay };
  };

  test('a wait of more than 120 s: sent, and not confirmed', async () => {
    const { result, relay } = await settle({ [RECEIPT]: [[429, '121']] });
    expect(submitOutcome(result)).toBe('unknown');
    expect(shortErrorMessage(result)).toContain('was not confirmed');
    expect(relay.sent).toHaveLength(1);
  });

  test('a short wait before the send is waited out, and the write goes through', async () => {
    const { result, relay } = await settle({ pm_getPaymasterStubData: [[429, '2']] });
    expect(result).toMatchObject({ success: true });
    expect(relay.methods.filter((m) => m === 'pm_getPaymasterStubData')).toHaveLength(2);
    expect(relay.sent).toHaveLength(1);
  });

  test('a quota answer behind a long 429 is still a quota answer', async () => {
    const { result, relay } = await settle({ pm_getPaymasterStubData: [[429, '3600']] }, '{"error_code":"quota_exceeded"}');
    expect(isQuotaExceededError(result)).toBe(true);
    expect(relay.sent).toHaveLength(0);
  });

  test.each<[string, NonNullable<Relay['answers']>]>([
    ['20 s at the paymaster, 10 s at the gas price, 1 s at the receipt', {
      pm_getPaymasterStubData: [[429, '20']],
      pimlico_getUserOperationGasPrice: [[429, '10']],
      [RECEIPT]: [[429, '1']],
    }],
    ['one 429 with 35 s', { [RECEIPT]: [[429, '35']] }],
    ['one 503 with 35 s', { [RECEIPT]: [[503, '35']] }],
    ['28 s at the gas price, then 4 s at the receipt', {
      pimlico_getUserOperationGasPrice: [[429, '28']],
      [RECEIPT]: ['none', [429, '4']],
    }],
    ['nine waits of 4 s', { [RECEIPT]: Array.from({ length: 9 }, () => ['none', [429, '4']] as const).flat() as Array<[number, string] | 'none'> }],
  ])('%s: written', async (_name, answers) => {
    const { result, relay } = await settle(answers);
    expect(result).toMatchObject({ success: true });
    expect(relay.sent).toHaveLength(1);
  });
});

// A new account: the chain read can be seconds behind the receipt of the write
// that created it (#1060).
describe('the second write of a new account', () => {
  const AA10 = 'UserOperation reverted during simulation with reason: AA10 sender already constructed';
  const AA20 = 'UserOperation reverted during simulation with reason: AA20 account not deployed';
  const OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

  function fake(opts: Partial<Relay> = {}): Relay {
    const relay: Relay = { deployed: false, extra: false, methods: [], sent: [], ...opts };
    global.fetch = relayFetch(relay) as unknown as typeof fetch;
    return relay;
  }
  const submit = (payloads: Buffer[] = ONE, extra: { mnemonic?: string; ownerPrivateKeyHex?: string; beforeSend?: () => void } = {}) => {
    const config = {
      ...getSubgraphConfig(),
      relayUrl: 'http://relay.invalid',
      mnemonic: PHRASE,
      chainId: 100,
      dataEdgeAddress: DATA_EDGE,
      entryPointAddress: entryPoint07Address,
      ...extra,
    };
    return payloads.length === 1 ? submitFactOnChain(payloads[0], config) : submitFactBatchOnChain(payloads, config);
  };
  const count = (relay: Relay, method: string) => relay.methods.filter((m) => m === method).length;
  /** One per operation the client builds. */
  const builds = (relay: Relay) => count(relay, 'pm_getPaymasterStubData');

  test.each([['single', ONE], ['batch', TWO]])(
    '%s: after a receipt, a stale chain read does not add the factory again',
    async (_name, payloads) => {
      const relay = fake();
      await submit(ONE);
      await submit(payloads);
      expect(relay.sent[0].factory).toBe(FACTORY);
      await expectOwnCall(relay.sent[1], payloads, true);
      expect(builds(relay)).toBe(2);
    },
  );

  test('each save uses a new nonce key, so a node that is behind gives no used sequence', async () => {
    const relay = fake();
    await submit();
    await submit();
    const keys = relay.sent.map((op) => BigInt(op.nonce) >> 64n);
    expect(keys[0]).not.toBe(0n);
    expect(keys[1]).not.toBe(keys[0]);
    expect(relay.sent.map(sequence)).toEqual([0n, 0n]);
  });

  test('a reverted call still leaves the account created', async () => {
    const relay = fake({ reverted: true });
    await submit();
    await submit();
    await expectOwnCall(relay.sent[1], ONE, true);
  });

  test('with the signing key of a bundle, the same account sends', async () => {
    const relay = fake();
    const key = Buffer.from(mnemonicToAccount(PHRASE).getHdKey().privateKey!).toString('hex');
    await submit(ONE, { mnemonic: undefined, ownerPrivateKeyHex: key });
    await expectOwnCall(relay.sent[0], ONE, false);
  });

  test('another account is not taken to exist', async () => {
    const relay = fake();
    await submit();
    await submit([record('fact-one', accountAddressOf(mnemonicToAccount(OTHER).address))], { mnemonic: OTHER });
    expect(relay.sent[1].factory).toBe(FACTORY);
  });

  test.each([['single', ONE], ['batch', TWO]])(
    '%s: AA10 from the sponsor: built once more without the factory, and remembered',
    async (_name, payloads) => {
      const relay = fake({ errors: { pm_getPaymasterStubData: [AA10] } });
      await submit(payloads);
      await submit(payloads);
      expect(relay.sent).toHaveLength(2);
      for (const op of relay.sent) await expectOwnCall(op, payloads, true);
    },
  );

  test.each([['AA10', AA10], ['AA20', AA20]])('%s from the send is not tried again', async (_name, refusal) => {
    const relay = fake({ errors: { eth_sendUserOperation: [refusal] } });
    const error = await submit().catch((e: unknown) => e);
    expect(submitOutcome(error)).toBe('refused');
    expect(builds(relay)).toBe(1);
    expect(count(relay, 'eth_sendUserOperation')).toBe(1);
  });

  test('no second try when a send was made, whatever the answer says', async () => {
    const relay = fake({ sendTries: ['lost'], errors: { eth_sendUserOperation: [AA10] } });
    const error = await submit().catch((e: unknown) => e);
    expect(submitOutcome(error)).toBe('unknown');
    expect(builds(relay)).toBe(1);
  });

  test('the second try asks the caller again right before its only send', async () => {
    const relay = fake({ errors: { pm_getPaymasterStubData: [AA10] } });
    const beforeSend = jest.fn(() => { throw new Error('forgotten meanwhile'); });
    await expect(submit(ONE, { beforeSend })).rejects.toThrow('forgotten meanwhile');
    expect(beforeSend).toHaveBeenCalledTimes(1);
    expect(relay.sent).toHaveLength(0);
  });

  test.each([['single', ONE], ['batch', TWO]])(
    '%s: AA20 right after the creation: waits and tries once more',
    async (_name, payloads) => {
      const relay = fake();
      await submit();
      relay.errors = { pm_getPaymasterStubData: [AA20] };
      await submit(payloads);
      expect(builds(relay)).toBe(3);
      await expectOwnCall(relay.sent[1], payloads, true);
    },
  );

  // The chain can drop a creation after its receipt.
  test('AA20 twice after a receipt: fails, and the next write reads the chain again', async () => {
    const relay = fake();
    await submit();
    relay.errors = { pm_getPaymasterStubData: [AA20, AA20] };
    await expect(submit()).rejects.toThrow();
    await submit();
    expect(relay.sent[1].factory).toBe(FACTORY);
  });

  test('AA10 and then AA20: the next write reads the chain again', async () => {
    const relay = fake({ errors: { pm_getPaymasterStubData: [AA10, AA20] } });
    await expect(submit()).rejects.toThrow();
    await submit();
    expect(relay.sent[0].factory).toBe(FACTORY);
  });

  test('at most one more try', async () => {
    const relay = fake({ errors: { pm_getPaymasterStubData: [AA10, AA10, AA10] } });
    await expect(submit()).rejects.toThrow();
    expect(builds(relay)).toBe(2);
    expect(relay.sent).toHaveLength(0);
  });

  test('other refusals are not tried again', async () => {
    const relay = fake({ errors: { pm_getPaymasterStubData: ['AA25 invalid account nonce'] } });
    await expect(submit()).rejects.toThrow();
    expect(builds(relay)).toBe(1);
  });

  test('the code is read from the refusal text only, never from addresses or call data', () => {
    const err = (details: string, message = '') => Object.assign(new Error(message), { details });
    expect(deployRefusal(err('AA10 sender already constructed'))).toBe('deployed');
    expect(deployRefusal(err('AA20 account not deployed'))).toBe('not-deployed');
    expect(deployRefusal(err('AA21 did not pay prefund', 'sender: 0xAA10 AA20'))).toBeUndefined();
    expect(deployRefusal(err('sender 0x00AA10ff rejected'))).toBeUndefined();
  });
});

// A second try must never store what was forgotten since the first one (#934).
describe('a forget between a refusal and the second try', () => {
  const OWNER = '0xabc';
  const CODES = { AA10: 'reverted: AA10 sender already constructed', QUEUED: 'AA10 sender already constructed: another deployment operation is already in the mempool', AA20: 'AA20 account not deployed' };
  const STAGE = { sponsor: 'pm_getPaymasterStubData', send: 'eth_sendUserOperation' };
  const rec = (id: string) => ({ id, encryptedBlob: 'aa', decayScore: 1, timestamp: '2026-01-02T03:04:05.000Z' });
  async function run(stage: keyof typeof STAGE, code: keyof typeof CODES, payloads: Buffer[], how: 'id' | 'listed' | 'none') {
    const relay: Relay = { deployed: false, extra: false, methods: [], sent: [], errors: { [STAGE[stage]]: [CODES[code]] } };
    const inner = relayFetch(relay) as any; const cache = new RecentWrites(); let listed = false; let blockedIds: string[] = [];
    const records = payloads.map((_, i) => rec(`new${i}`)); let refused = false;
    global.fetch = (async (u: any, i: any) => {
      const q = JSON.parse(i.body); const res = await inner(u, i);
      if (!refused && q.method === STAGE[stage]) { refused = true;
        // right after the refusal, before the second try
        setTimeout(() => {
          if (how === 'id') blockedIds = [...cache.blockUnsent(OWNER, ['new0'])];
          if (how === 'listed') listed = true;
        }, 0); }
      return res; }) as any;
    DEPLOY_WAIT.settleMs = 60;
    if (code !== 'AA20') { // no wait of its own: hold the next request a moment, as a real network does
      const f = global.fetch as any; global.fetch = (async (u: any, i: any) => { const r = await f(u, i); await new Promise((z) => setTimeout(z, 20)); return r; }) as any; }
    const config = { ...getSubgraphConfig(), relayUrl: 'http://relay.invalid', mnemonic: PHRASE, chainId: 100, dataEdgeAddress: DATA_EDGE, entryPointAddress: entryPoint07Address };
    let error: unknown;
    await submitTracked({ cache, owner: OWNER, records, outcome: submitOutcome, blocked: () => listed,
      submit: (beforeSend) => payloads.length === 1 ? submitFactOnChain(payloads[0], { ...config, beforeSend }) : submitFactBatchOnChain(payloads, { ...config, beforeSend }) }).catch((e) => { error = e; });
    return { stored: relay.sent.length, sends: relay.methods.filter((m) => m === STAGE.send).length, blockedIds, error, pending: cache.pendingFor(OWNER).length };
  }
  for (const stage of ['sponsor', 'send'] as const) for (const code of ['AA10', 'QUEUED', 'AA20'] as const) for (const [size, p] of [['single', ONE], ['batch', TWO]] as const) {
    test.each(['id', 'listed'] as const)(`${code} from ${stage}, ${size}: a forget (%s) meanwhile, nothing is stored after it`, async (how) => {
      const r = await run(stage, code, p, how);
      expect({ stored: r.stored }).toEqual({ stored: 0 });
      expect(r.error).toBeDefined(); expect(r.pending).toBe(0);
    });
  }
  test.each(['AA10', 'AA20'] as const)('%s from the sponsor step without a forget: stored once', async (code) => { const r = await run('sponsor', code, ONE, 'none'); expect(r.stored).toBe(1); expect(r.error).toBeUndefined(); });
  test.each(['AA10', 'QUEUED', 'AA20'] as const)('%s from the send, no forget: no second operation, nothing pending', async (code) => { const r = await run('send', code, ONE, 'none'); expect(r.sends).toBe(1); expect(r.stored).toBe(0); expect(r.pending).toBe(0); expect(submitOutcome(r.error)).toBe('refused'); });
});

describe('a write with sign-in: the access token stops working at the send', () => {
  /** The fake relay with sign-in routes. It refuses the first send with `token_expired`. */
  function signedRelay(secondLogin: 'ok' | 'refused') {
    const relay: Relay = { deployed: true, extra: false, methods: [], sent: [] };
    const rpc = relayFetch(relay);
    const sends: Array<{ authorization: string; body: string }> = [];
    let logins = 0;
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
    global.fetch = (async (url: unknown, init: { body: string; headers?: Record<string, string> }) => {
      const route = String(url);
      if (route.endsWith('/v1/auth/challenge')) return json(200, { nonce: '0x01', domain: 'relay.invalid', chain_id: 100, expiry: 1 });
      if (route.endsWith('/v1/auth/login')) {
        logins++;
        if (logins > 1 && secondLogin === 'refused') return json(401, { error_code: 'bad_signature' });
        return json(200, { access_token: `T${logins}`, expires_in: 86400 });
      }
      if (init.body.includes('"eth_sendUserOperation"')) {
        sends.push({ authorization: init.headers!.Authorization!, body: init.body });
        if (sends.length === 1) return json(401, { error_code: 'token_expired' });
      }
      return rpc(url, init);
    }) as unknown as typeof fetch;
    const login = new RelayLogin({
      relayUrl: 'http://relay.invalid', smartAccount: SENDER, authKeyHex: 'ab', signingKeyHex: () => '11', signLogin: () => '00',
    });
    const save = () => submitFactOnChain(ONE[0], {
      ...getSubgraphConfig(), relayUrl: 'http://relay.invalid', mnemonic: PHRASE, chainId: 100,
      dataEdgeAddress: DATA_EDGE, entryPointAddress: entryPoint07Address, auth: login,
    });
    return { relay, sends, save, logins: () => logins };
  }

  test('one new sign-in and the same operation once more: it is stored once', async () => {
    const r = signedRelay('ok');
    await r.save();
    expect(r.logins()).toBe(2);
    expect(r.sends.map((s) => s.authorization)).toEqual(['Bearer T1', 'Bearer T2']);
    expect(r.sends[1]!.body).toBe(r.sends[0]!.body);
    // The refused send never reached the bundler.
    expect(r.relay.sent).toHaveLength(1);
  });

  test('the new sign-in is refused: the write is known not to have happened', async () => {
    const r = signedRelay('refused');
    const error = await r.save().then(() => undefined, (e: unknown) => e);
    expect(error).toBeDefined();
    expect(submitOutcome(error)).toBe('refused');
    expect(r.sends).toHaveLength(1);
    expect(r.relay.sent).toHaveLength(0);
  });
});
