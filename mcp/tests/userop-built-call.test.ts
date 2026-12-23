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
import { submitOutcome } from '../src/forget/submit-outcome';
import { isQuotaExceededError, shortErrorMessage } from '../src/tools/write-errors';

// Public BIP-39 test vector.
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const DATA_EDGE = '0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6';
const SENDER = '0x1111111111111111111111111111111111111111';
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
}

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
      case 'eth_getCode': return relay.deployed ? '0x6001' : '0x';
      case 'eth_call':
        // No `to`: the sender-address helper. With `to`: EntryPoint.getNonce.
        return params[0].to
          ? toHex(0n, { size: 32 })
          : encodeAbiParameters([{ type: 'address' }], [SENDER]);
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
          userOpHash: params[0], success: true, sender: SENDER, nonce: '0x0',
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
  expect(BigInt(op.nonce)).toBe(0n);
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

const ONE = [Buffer.from('fact-one')];
const TWO = [Buffer.from('fact-one'), Buffer.from('fact-two')];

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
