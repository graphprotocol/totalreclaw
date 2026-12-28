/**
 * The built server against a relay with sign-in: it signs in with the account's
 * own key, sends the token and never the auth key, and signs out when the host
 * closes stdin. Needs `npm run build`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mnemonicToAccount } from 'viem/accounts';

const core = require('@totalreclaw/core') as {
  recoverLoginSigner: (challengeJson: string, signatureHex: string) => string;
  deriveBundleFromMnemonic: (p: string, chain: bigint, by: string, account: string) => string;
};

const PHRASE = `${'abandon '.repeat(11)}about`; // public BIP-39 test vector
const TOKEN = 'tra_stg_' + 'T'.repeat(43);

async function relay(refuse?: string) {
  const requests: Array<{ path: string; authorization?: string; body: string }> = [];
  let host = '';
  const nonce = '0x' + 'ab'.repeat(32);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const route = req.url!.split('?')[0]!;
      requests.push({ path: route, authorization: req.headers.authorization, body });
      const json = (value: unknown) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(value));
      };
      if (route === '/v1/auth/challenge') {
        return json({ success: true, nonce, domain: host, chain_id: 100, expiry: 1893456000, expires_in: 300 });
      }
      if (route === '/v1/auth/login' && refuse) {
        res.statusCode = 401;
        return json({ success: false, error_code: refuse, domain: host });
      }
      if (route === '/v1/auth/login') return json({ success: true, access_token: TOKEN, expires_in: 86400 });
      if (route === '/v1/auth/logout') return json({ success: true });
      if (route === '/v1/billing/status') {
        return json({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20), free_writes_used: 0, free_writes_limit: 250 });
      }
      return json({ success: true, data: { facts: [] } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `http://${host}`, host, nonce, requests, close: () => server.close() };
}

test.each(['phrase', 'bundle'] as const)('a %s signs in with its own key and signs out', async (kind) => {
  const service = await relay();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-login-'));
  fs.mkdirSync(path.join(home, '.totalreclaw'), { mode: 0o700 });
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, TOTALRECLAW_SERVER_URL: service.url };
  if (kind === 'phrase') {
    env.TOTALRECLAW_RECOVERY_PHRASE = PHRASE;
  } else {
    const bundle = core.deriveBundleFromMnemonic(PHRASE, 100n, 'local-migration', '0x' + '11'.repeat(20));
    fs.writeFileSync(path.join(home, '.totalreclaw', 'credentials.json'), JSON.stringify({ version: 2, ...JSON.parse(bundle) }), { mode: 0o600 });
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 600 && !done(); i++) await new Promise((r) => setTimeout(r, 50));
    if (!done()) throw new Error(`timed out: ${stderr}`);
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'totalreclaw_status', arguments: {} } });
    await until(() => stdout.includes('"id":2'));
    child.stdin.end();
    await until(() => service.requests.some((r) => r.path === '/v1/auth/logout'));

    const of = (route: string) => service.requests.filter((r) => r.path === route);
    expect(of('/v1/auth/login')).toHaveLength(1);
    expect(of('/v1/register')).toHaveLength(0);
    const sent = JSON.parse(of('/v1/auth/login')[0]!.body);
    const signer = core.recoverLoginSigner(
      JSON.stringify({ domain: service.host, chainId: 100, smartAccount: sent.smart_account, nonce: service.nonce, expiry: 1893456000 }),
      sent.signature.slice(2),
    );
    expect(signer.toLowerCase()).toBe(mnemonicToAccount(PHRASE).address.toLowerCase());
    const others = service.requests.filter((r) => !['/v1/auth/challenge', '/v1/auth/login'].includes(r.path));
    expect(others.length).toBeGreaterThan(1);
    for (const r of others) expect(r.authorization).toBe(`Bearer ${TOKEN}`);
    expect(of('/v1/auth/logout')[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(stderr + stdout).not.toContain(TOKEN);
    expect(stderr + stdout).not.toContain(sent.signature.slice(2));
  } finally {
    child.kill();
    await exited;
    service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test('a refused sign-in: every tool says why, and nothing is sent with a credential', async () => {
  const service = await relay('smart_account_mismatch');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-login-'));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js')], {
    env: { PATH: process.env.PATH ?? '', HOME: home, TOTALRECLAW_SERVER_URL: service.url, TOTALRECLAW_RECOVERY_PHRASE: PHRASE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
  child.stderr.resume();
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const send = (message: object) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const answer = async (id: number, name: string, args: object) => {
    send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    for (let i = 0; i < 1200; i++) {
      const line = stdout.split('\n').find((l) => l.includes(`"id":${id}`) && l.endsWith('}'));
      if (line) return JSON.parse(line).result.content[0].text as string;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no answer to ${name}`);
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
    for (const [id, name, args] of [
      [2, 'totalreclaw_status', {}],
      [3, 'totalreclaw_recall', { query: 'coffee' }],
      [4, 'totalreclaw_remember', { fact: 'The user drinks green tea.' }],
    ] as const) {
      const said = await answer(id, name, args);
      expect(said).toContain('works out another account. Check the relay address');
    }
    expect(service.requests.filter((r) => r.authorization)).toEqual([]);
  } finally {
    child.kill();
    await exited;
    service.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
