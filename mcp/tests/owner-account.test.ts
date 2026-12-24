/**
 * The account a record names is the account that sends it.
 *
 * The check before each send is in `userop-built-call.test.ts`. Here: the
 * address at the start (never zero, never the owner key's own address), and a
 * start without an account when it cannot be had. No request leaves a process:
 * the chain and the relay are stand-ins. Public BIP-39 test vector.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mnemonicToAccount } from 'viem/accounts';

let lookupAnswer: () => string;
jest.mock('permissionless/accounts', () => ({
  toSimpleSmartAccount: async () => ({ address: lookupAnswer() }),
}));

import { AccountAddressUnavailableError, deriveSmartAccountAddress } from '../src/smart-account-address';
import { createCredentialActivator, ACTIVATION_RETRY_COOLDOWN_MS } from '../src/credential-activation';
import { handlePair } from '../src/tools/pair';
import { encodeFactProtobuf, factOwner } from '../src/subgraph/protobuf';
import type { UnusableCredentials } from '../src/dispatch';

const PHRASE = `${'abandon '.repeat(11)}about`;
const EOA = mnemonicToAccount(PHRASE).address;
const ACCOUNT = `0x${'11'.repeat(20)}`;
const ZERO = `0x${'0'.repeat(40)}`;

const tmp: string[] = [];
const tmpDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-owner-'));
  tmp.push(dir);
  return dir;
};
afterAll(() => tmp.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

test('the owner of a record is read back', () => {
  const record = encodeFactProtobuf({
    id: 'id-1', timestamp: '2026-01-01T00:00:00.000Z', owner: ACCOUNT, encryptedBlob: 'ab'.repeat(200),
    blindIndices: ['aa'], decayScore: 0.5, source: 's', contentFp: 'fp', agentId: 'a',
  });
  expect(factOwner(record)).toBe(ACCOUNT);
  for (const other of ['', 'fact-one', '\x1a\x7f']) expect(factOwner(Buffer.from(other))).toBeUndefined();
});

test('the address at the start is an account address or nothing', async () => {
  lookupAnswer = () => ACCOUNT;
  await expect(deriveSmartAccountAddress(PHRASE)).resolves.toBe(ACCOUNT);
  for (const answer of [ZERO, EOA, EOA.toLowerCase(), '0x']) {
    lookupAnswer = () => answer;
    await expect(deriveSmartAccountAddress(PHRASE)).rejects.toThrow(AccountAddressUnavailableError);
  }
  lookupAnswer = () => {
    throw new Error('fetch failed');
  };
  await expect(deriveSmartAccountAddress(PHRASE)).rejects.toThrow(AccountAddressUnavailableError);
});

test('a start without the address does not end the server, and is tried again (phrase from the environment)', async () => {
  let fails = true;
  let state: string | null = null;
  let unusable: UnusableCredentials | undefined;
  let clock = 1_000_000;
  const activator = createCredentialActivator<string>({
    credentialsPath: path.join(tmpDir(), 'credentials.json'), // no file
    isSelfHosted: () => false,
    resolveCredential: () => ({ kind: 'mnemonic', mnemonic: PHRASE }),
    initFromBundle: async () => 'bundle',
    initFromMnemonic: async () => {
      if (fails) throw new AccountAddressUnavailableError('the network endpoint did not answer');
      return ACCOUNT;
    },
    isUsableMnemonic: () => true,
    ownerAddress: (s) => s,
    getState: () => state,
    commit: (next) => {
      state = next;
    },
    getUnusable: () => unusable,
    setUnusable: (u) => {
      unusable = u;
    },
    log: () => {},
    now: () => clock,
  });

  await activator.activate('startup');
  expect(state).toBeNull();
  expect(unusable).toMatchObject({ reason: 'activation_failed', message: expect.stringContaining('look up its address') });

  fails = false;
  await activator.tryReload(); // within the cooldown
  expect(state).toBeNull();
  clock += ACTIVATION_RETRY_COOLDOWN_MS;
  await activator.tryReload();
  expect(state).toBe(ACCOUNT);
  expect(unusable).toBeUndefined();
});

test('pairing is not offered as if there were no account', async () => {
  const openSession = jest.fn();
  const res = await handlePair({} as never, undefined, {
    credentialsPath: path.join(tmpDir(), 'credentials.json'),
    openSession,
    isConfigured: () => false,
    getUnusableCredentials: () => ({ reason: 'activation_failed', message: 'the account could not start' }),
  });
  expect(JSON.parse(res.content[0].text)).toMatchObject({ already_configured: true, reason: 'activation_failed' });
  expect(openSession).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------------------
// The built server
// ---------------------------------------------------------------------------

/** Loaded into the server with `--import`: every request is answered here. */
const FAKE_NET = `
import fs from 'node:fs';
const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname === 'relay.test') {
    fs.appendFileSync(process.env.NETLOG, url.pathname + url.search + '\\n');
    if (url.pathname === '/v1/billing/status') return json({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20) });
    return json({ success: true, data: { blindIndexes: [], facts: [] } });
  }
  if (process.env.CHAIN === 'dead') throw new TypeError('fetch failed');
  const answer = (b) => ({ jsonrpc: '2.0', id: b.id, result: b.method === 'eth_call' ? '0x' + '0'.repeat(24) + '11'.repeat(20) : b.method === 'eth_getCode' ? '0x60' : '0x14a34' });
  const body = JSON.parse(init.body);
  return json(Array.isArray(body) ? body.map(answer) : answer(body));
};
`;

async function startServer(env: Record<string, string>, credentials?: object) {
  const home = tmpDir();
  if (credentials) {
    fs.mkdirSync(path.join(home, '.totalreclaw'), { mode: 0o700 });
    fs.writeFileSync(path.join(home, '.totalreclaw', 'credentials.json'), JSON.stringify(credentials), { mode: 0o600 });
  }
  const net = path.join(home, 'fake-net.mjs');
  const netLog = path.join(home, 'net.log');
  fs.writeFileSync(net, FAKE_NET);
  fs.writeFileSync(netLog, '');
  const child = spawn(process.execPath, ['--import', net, path.join(__dirname, '..', 'dist', 'index.js')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: home, NETLOG: netLog,
      TOTALRECLAW_SERVER_URL: 'https://relay.test', TOTALRECLAW_PAIR_RELAY_URL: 'ws://127.0.0.1:9', ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const waiters = new Map<number, (m: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (buffer + chunk.toString('utf8')).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const own = ++id;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}: ${stderr}`)), 30_000);
      waiters.set(own, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: own, method, params })}\n`);
    });
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'owner-test', version: '0.0.0' } });
  return {
    netLog: () => fs.readFileSync(netLog, 'utf8'),
    call: async (name: string, args: object = {}) =>
      (await request('tools/call', { name, arguments: args })).result.content[0].text as string,
    stop: () => child.kill(),
  };
}

test('built server: a bundle that holds the owner key address has its account looked up', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  const bundle = JSON.parse(core.deriveBundleFromMnemonic(PHRASE, 100n, 'local-migration', EOA));
  const server = await startServer({}, { version: 2, ...bundle });
  try {
    expect(server.netLog()).toContain(`/v1/billing/status?wallet_address=${ACCOUNT}`);
    expect(server.netLog().toLowerCase()).not.toContain(EOA.toLowerCase());
  } finally {
    server.stop();
  }
}, 60_000);

test('built server: with no answer to the lookup it starts without an account and says why', async () => {
  const server = await startServer({ CHAIN: 'dead', TOTALRECLAW_RECOVERY_PHRASE: PHRASE });
  try {
    const said = JSON.parse(await server.call('totalreclaw_recall', { query: 'anything' }));
    expect(said).toMatchObject({ error: 'not_configured', reason: 'activation_failed' });
    expect(said.message).toContain('look up its address');
    expect(server.netLog()).toBe('');
  } finally {
    server.stop();
  }
}, 90_000);
