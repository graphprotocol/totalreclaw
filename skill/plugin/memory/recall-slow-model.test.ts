// scanner-sim: allow (test only; not in the npm package)
/**
 * The first turn of a new install: the embedding model loads slowly and the
 * search fails. Automatic recall still answers in the host's time, keeps the
 * one-time welcome, and does not blame a service that works.
 *
 * Run with: npx tsx memory/recall-slow-model.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'tr-slow-model-'));
mkdirSync(path.join(home, '.totalreclaw'));
writeFileSync(path.join(home, '.totalreclaw', 'groups-marks.json'), JSON.stringify({ marks: {}, before: 0, gateSince: 1 }));
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_CREDENTIALS_PATH: path.join(home, 'credentials.json'),
  TOTALRECLAW_RECOVERY_PHRASE: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  TOTALRECLAW_SERVER_URL: 'http://relay.test',
  TOTALRECLAW_RPC_URL: 'http://rpc.test',
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
});

// An installed embedder bundle whose model takes a minute to load.
const bundle = path.join(home, '.totalreclaw', 'embedder', 'v1');
const files = {
  'node_modules/@huggingface/transformers/package.json': JSON.stringify({
    name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
  }),
  'node_modules/@huggingface/transformers/index.mjs': `
export class AutoTokenizer { static async from_pretrained() { return async (text) => ({ text }); } }
export class AutoModel { static async from_pretrained() {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  return async () => ({ sentence_embedding: { data: new Float32Array(640) } });
} }
export async function pipeline() {}
`,
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
for (const [name, text] of Object.entries(files)) {
  mkdirSync(path.dirname(path.join(bundle, name)), { recursive: true });
  writeFileSync(path.join(bundle, name), text);
}
writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({
  version: 'v1', model_id: 'harrier-oss-270m-q4', dimension: 640, tarball_sha256: sha(''), tarball_size_bytes: 0,
  files: Object.entries(files).map(([p, t]) => ({ path: p, sha256: sha(t), size: Buffer.byteLength(t) })),
}));

let searchDown = true;
let rows: Array<{ id: string; encryptedBlob: string }> = [];
console.error = () => {};
globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  if (url.host === 'rpc.test') return json({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(24)}${'a'.repeat(40)}` });
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  if (url.pathname === '/v1/register') return json({ success: true, user_id: 'u1' });
  if (url.pathname.startsWith('/v1/billing')) return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100 });
  const query = String(JSON.parse(String(init?.body)).query);
  if (searchDown) return new Response('down', { status: 503 });
  const facts = rows.map((r) => ({ ...r, encryptedEmbedding: null, decayScore: '1', timestamp: '1700000000', createdAt: '1700000000', isActive: true }));
  if (/SearchByBlindIndex/.test(query)) return json({ data: { blindIndexes: facts.map((f) => ({ id: `i-${f.id}`, fact: { id: f.id } })) } });
  return json({ data: { facts, blindIndexes: [], globalStates: [] } });
}) as typeof fetch;

const { deriveKeys, encrypt } = await import('../crypto/crypto.js');
const { buildCanonicalClaim } = await import('../extraction/claims-helper.js');
const { default: plugin } = await import('../index.js');

type Handler = (event: unknown, ctx: unknown) => Promise<{ prependContext: string } | undefined>;
const handlers = new Map<string, Handler>();
const noop = () => {};
plugin.register(new Proxy(
  {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    config: {},
    pluginConfig: {},
    // The command line session: a direct chat of the owner.
    runtime: { agent: { session: { getSessionEntry: () => undefined } } },
    on: (hook: string, handler: Handler) => handlers.set(hook, handler),
  } as Record<string, unknown>,
  { get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined) },
) as never);

let run = 0;
const ask = async () => {
  const started = Date.now();
  const out = await handlers.get('before_prompt_build')!(
    { prompt: 'where is my bicycle now?', messages: [] }, { runId: `r${++run}`, sessionKey: 'agent:main:main' });
  assert.ok(Date.now() - started < 14_000, `automatic recall took ${Date.now() - started} ms`);
  return out?.prependContext ?? '';
};

// The first recall fails: the model is told, and the welcome is in the same block.
let block = await ask();
assert.match(block, /cannot reach the memory service now/);
assert.match(block, /TotalReclaw is active/, 'the one-time welcome');

// The service works and the model still loads: recall goes on with the words alone.
searchDown = false;
const { encryptionKey } = deriveKeys(process.env.TOTALRECLAW_RECOVERY_PHRASE!);
rows = [{
  id: '01900000-0000-7000-8000-000000000001',
  encryptedBlob: Buffer.from(encrypt(
    buildCanonicalClaim({ fact: { text: 'The bicycle is in the cellar', type: 'claim', importance: 8, action: 'ADD' }, importance: 8, sourceAgent: 'test' }),
    encryptionKey,
  ), 'base64').toString('hex'),
}];
block = await ask();
assert.match(block, /in the cellar/);
assert.doesNotMatch(block, /cannot reach/);

console.log('ok - recall-slow-model');
process.exit(0);
