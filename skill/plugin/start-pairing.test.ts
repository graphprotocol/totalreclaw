// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * Two pairings that finish at the same time: one account is written, the other
 * one is refused.
 *
 * Run with: npx tsx start-pairing.test.ts
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-start-pairing-'));
const file = path.join(home, '.totalreclaw', 'credentials.json');
const sessionsPath = path.join(home, '.totalreclaw', 'pair-sessions.json');
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9',
  TOTALRECLAW_RPC_URL: 'http://127.0.0.1:9/rpc',
  TOTALRECLAW_PAIR_RELAY_URL: 'ws://127.0.0.1:9',
  TOTALRECLAW_CREDENTIALS_PATH: file,
  TOTALRECLAW_PAIR_SESSIONS_PATH: sessionsPath,
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
});

// The address lookups answer together, after both pairings have asked.
const waiting: Array<() => void> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const body = init?.body ? String(init.body) : '';
  if (body.includes('0x8cb84e18')) {
    await new Promise<void>((go) => {
      waiting.push(go);
      if (waiting.length === 2) waiting.forEach((w) => w());
    });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + 'a1'.repeat(20) }));
  }
  if (url.startsWith(base)) return realFetch(input, init);
  return new Response('{}', { status: 503 });
}) as typeof fetch;

const routes = new Map<string, http.RequestListener>();
const server = http.createServer((req, res) => {
  void routes.get(new URL(req.url ?? '/', 'http://localhost').pathname)!(req, res);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const { default: plugin } = await import('./index.js');
const { createPairSession } = await import('./pairing/pair-session-store.js');
const { generateGatewayKeypair, encryptPairingPayload } = await import('./pairing/pair-crypto.js');
const noop = (): void => {};
plugin.register({
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  config: { agents: { defaults: { model: {} } }, models: { providers: {} } },
  pluginConfig: {},
  registerTool: noop, registerService: noop, registerCommand: noop, registerCli: noop, on: noop,
  registerHttpRoute: (r: { path: string; handler: http.RequestListener }) => { routes.set(r.path, r.handler); },
} as unknown as Parameters<typeof plugin.register>[0]);

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

/** A browser that has scanned the link and typed the code; returns its upload. */
async function browser(phrase: string): Promise<() => Promise<number>> {
  const gateway = generateGatewayKeypair();
  const s = await createPairSession(sessionsPath, {
    mode: 'generate',
    operatorContext: { channel: 'cli' },
    rngPrivateKey: () => Buffer.from(gateway.skB64, 'base64url'),
    rngPublicKey: () => Buffer.from(gateway.pkB64, 'base64url'),
  });
  const device = generateGatewayKeypair();
  const api = `${base}/plugin/totalreclaw/pair`;
  await realFetch(`${api}/start?sid=${s.sid}&c=${s.secondaryCode}`);
  const enc = encryptPairingPayload({
    skLocalB64: device.skB64, pkRemoteB64: s.pkGatewayB64, sid: s.sid, plaintext: Buffer.from(phrase),
  });
  return async () => (await realFetch(`${api}/respond`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ v: 1, sid: s.sid, pk_d: device.pkB64, nonce: enc.nonceB64, ct: enc.ciphertextB64 }),
  }).then(async (r) => { if (r.status !== 200) console.log('# refused:', r.status, await r.text()); return r; })).status;
}

// Public BIP-39 test vectors.
const uploads = [
  await browser('legal winner thank year wave sausage worth useful legal winner thank yellow'),
  await browser('test test test test test test test test test test test junk'),
];
const statuses = await Promise.all(uploads.map((upload) => upload()));
assert(statuses.filter((s) => s === 200).length === 1, `one pairing succeeds (${statuses.join()})`);
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
const winner = statuses[0] === 200 ? 'legal' : 'test';
assert(saved.mnemonic.startsWith(winner), 'and the file holds its account');
assert(saved.scope_address_eoa && saved.scope_address === '0x' + 'a1'.repeat(20), 'with its address, bound to the phrase');

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
