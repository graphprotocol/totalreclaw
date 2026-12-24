/**
 * The account a record names is the account that sends it, and its address is
 * computed from the key on this computer.
 *
 * The check before each send is in `userop-built-call.test.ts`. No request
 * leaves a process: the chain and the relay are stand-ins. Public BIP-39 test
 * vector; the addresses are core's fixture, read once from the chain.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { mnemonicToAccount } from 'viem/accounts';

import { deriveSmartAccountAddress, smartAccountAddressOfKey } from '../src/smart-account-address';
import { serveTotalReclawStdio } from '../src/server-setup';
import { encodeFactProtobuf, factOwner } from '../src/subgraph/protobuf';

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/account-address-v1.json'), 'utf8'),
) as { vectors: Array<{ owner: string; smart_account: string }> };

const PHRASE = `${'abandon '.repeat(11)}about`;
const OWNER = mnemonicToAccount(PHRASE);
const EOA = OWNER.address;
const ACCOUNT = fixture.vectors[0].smart_account;
const OTHER = `0x${'11'.repeat(20)}`;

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

test('key -> owner -> address, equal to the fixture, without a request', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
  try {
    expect(EOA.toLowerCase()).toBe(fixture.vectors[0].owner.toLowerCase());
    await expect(deriveSmartAccountAddress(PHRASE)).resolves.toBe(ACCOUNT);
    const key = Buffer.from(OWNER.getHdKey().privateKey!).toString('hex');
    expect(smartAccountAddressOfKey(key)).toBe(ACCOUNT);
    expect(smartAccountAddressOfKey(`0x${key}`)).toBe(ACCOUNT);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test('the memory resource says why an account could not be loaded', async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveTotalReclawStdio(
    {
      callTool: async () => ({ content: [] }),
      isManagedMode: () => false,
      isUnconfigured: () => true,
      unconfiguredReason: () => 'the account could not start',
      getClient: async () => {
        throw new Error('not called');
      },
    },
    { transport: serverSide },
  );
  const client = new Client({ name: 'owner-test', version: '0.0.0' });
  await client.connect(clientSide);
  const { contents } = await client.readResource({ uri: 'memory://context/summary' });
  expect((contents[0] as { text: string }).text).toContain('the account could not start');
  await client.close();
  await handle.close();
});

// ---------------------------------------------------------------------------
// The built server
// ---------------------------------------------------------------------------

/** Loaded into the server with `--import`: every request is answered here. */
const FAKE_NET = `
import fs from 'node:fs';
const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url ?? input));
  if (url.hostname !== 'relay.test') throw new TypeError('fetch failed');
  fs.appendFileSync(process.env.NETLOG, url.pathname + url.search + '\\n');
  if (url.pathname === '/v1/billing/status') return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100, data_edge_address: '0x' + '22'.repeat(20) });
  return json({ success: true, data: { blindIndexes: [], facts: [] } });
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

test.each([
  ['the signing key address', EOA],
  ['another address', OTHER],
])('built server: a bundle file that names %s is not believed, and the status says so', async (_name, stored) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  const bundle = JSON.parse(core.deriveBundleFromMnemonic(PHRASE, 100n, 'local-migration', stored));
  const server = await startServer({}, { version: 2, ...bundle });
  try {
    const status = JSON.parse(await server.call('totalreclaw_status', { wallet_address: `0x${'33'.repeat(20)}` }));
    expect(status.scope_address).toBe(ACCOUNT);
    expect(status.note).toContain('names another account address');
    expect(status.formatted).toContain(status.note);
    const asked = server.netLog().toLowerCase();
    expect(asked).toContain(`wallet_address=${ACCOUNT}`);
    for (const address of [stored, `0x${'33'.repeat(20)}`]) expect(asked).not.toContain(address.toLowerCase());
  } finally {
    server.stop();
  }
}, 60_000);

test('built server: starts with its account when no chain endpoint answers', async () => {
  const server = await startServer({ TOTALRECLAW_RECOVERY_PHRASE: PHRASE });
  try {
    const status = JSON.parse(await server.call('totalreclaw_status', {}));
    expect(status.scope_address).toBe(ACCOUNT);
    expect(status.note).toBeUndefined();
  } finally {
    server.stop();
  }
}, 90_000);
