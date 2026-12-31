// scanner-sim: allow (test only; not in the npm package)
/**
 * `tr pair` with sign-in: a relay that has it makes the account at the sign-in,
 * one without it is registered with. Either way the user id is saved. Uses the
 * public BIP-39 test phrase.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { encryptPairingPayload, generateGatewayKeypair } from './pair-crypto.js';

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

// --- relay CLI end to end against a loopback stub -------------------------
async function startRelay(opts: { echoReplace: boolean; confirm: boolean }) {
  const http = createServer((_req, res) => { res.statusCode = 500; res.end('{}'); });
  const wss = new WebSocketServer({ server: http });
  const seen: Record<string, unknown>[] = [];
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      seen.push(msg);
      if (msg.type !== 'open') return;
      ws.send(JSON.stringify({
        type: 'opened', token: 'tok1234567890abc',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        ...(opts.echoReplace && msg.replace === true ? { replace: true } : {}),
      }));
      setTimeout(() => {
        const dev = generateGatewayKeypair();
        const { nonceB64, ciphertextB64 } = encryptPairingPayload({
          skLocalB64: dev.skB64, pkRemoteB64: String(msg.gateway_pubkey),
          sid: 'tok1234567890abc', plaintext: Buffer.from(PHRASE, 'utf-8'),
        } as never);
        ws.send(JSON.stringify({
          type: 'forward', client_pubkey: dev.pkB64, nonce: nonceB64, ciphertext: ciphertextB64,
          ...(opts.confirm ? { replace_confirmed: true } : {}),
        }));
      }, 20);
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as AddressInfo).port;
  return { url: `ws://127.0.0.1:${port}`, seen, close: () => { wss.close(); http.close(); } };
}


const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pair-signin-'));
const relay = await startRelay({ echoReplace: true, confirm: true });
const credentials = path.join(home, 'credentials.json');
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_PAIR_RELAY_URL: relay.url,
  TOTALRECLAW_CREDENTIALS_PATH: credentials,
});

let signIn = true;
let refused = false;
let paths: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = new URL(String(input));
  paths.push(url.pathname);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname.startsWith('/v1/auth/')) {
    if (!signIn) return json({}, 404);
    if (refused) return json({ error_code: 'rate_limited' }, 429);
    if (url.pathname.endsWith('/challenge')) {
      return json({ domain: url.host, chain_id: 100, nonce: `0x${'ab'.repeat(32)}`, expiry: Math.floor(Date.now() / 1000) + 300 });
    }
    return json({ access_token: 'token-1', expires_in: 86_400 });
  }
  if (url.pathname === '/v1/register') return json({ success: true, user_id: 'registered' });
  throw new Error(`unexpected request: ${url.pathname}`);
}) as typeof fetch;

const { main } = await import('../cli/tr-cli.js');

for (const offered of [true, false]) {
  signIn = offered;
  paths = [];
  fs.rmSync(credentials, { force: true });
  process.argv = ['node', 'tr-cli.js', 'pair', '--json'];
  await main();
  const saved = JSON.parse(fs.readFileSync(credentials, 'utf8'));
  assert.equal(paths.includes('/v1/register'), !offered, paths.join(' '));
  assert.equal(paths.includes('/v1/auth/logout'), offered, paths.join(' '));
  assert.ok(offered ? /^[0-9a-f]{32}$/.test(saved.userId) : saved.userId === 'registered', saved.userId);
  assert.ok(saved.scope_address, 'the address is saved');
  console.log(`ok - tr pair, relay ${offered ? 'with sign-in: no registration' : 'without sign-in: registers'}; user id saved`);
}
signIn = refused = true;
paths = [];
fs.rmSync(credentials, { force: true });
process.argv = ['node', 'tr-cli.js', 'pair', '--json'];
await main();
assert.equal(paths.includes('/v1/register'), false, paths.join(' '));
assert.equal(JSON.parse(fs.readFileSync(credentials, 'utf8')).userId, undefined);
console.log('ok - tr pair, sign-in refused: nothing is registered');
relay.close();
console.log('ALL TESTS PASSED');
process.exit(0);
