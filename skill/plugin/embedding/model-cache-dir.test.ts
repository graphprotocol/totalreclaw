// scanner-sim: allow — a test, not in the package; it starts itself again as a second gateway.
/**
 * OpenClaw 2026.12.19 runs the bundle from a temporary copy of it. The model
 * stays in the bundle folder on disk, so a second start needs no network.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { configureEmbedder, generateEmbedding } from './embedding.js';

// A transformers package whose own cache folder is that of a temporary copy.
const files: Record<string, string> = {
  'node_modules/@huggingface/transformers/package.json': JSON.stringify({
    name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
  }),
  'node_modules/@huggingface/transformers/index.mjs': `
import fs from 'node:fs';
import path from 'node:path';
export const env = { cacheDir: process.env.HOST_COPY, remoteHost: 'https://huggingface.co/', fetch: (url) => fetch(url) };
async function file(id, name) {
  const at = path.join(env.cacheDir, id, name);
  if (!fs.existsSync(at)) {
    const body = await (await env.fetch('https://huggingface.co/' + id + '/resolve/main/' + name)).text();
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, body);
  }
  return fs.readFileSync(at, 'utf8');
}
export class AutoTokenizer { static async from_pretrained(id) { await file(id, 'tokenizer.json'); return async () => ({}); } }
export class AutoModel { static async from_pretrained(id) {
  const weight = Number(await file(id, 'onnx/model_q4.onnx'));
  return async () => ({ sentence_embedding: { data: new Float32Array(640).fill(weight) } });
} }
export async function pipeline() {}
`,
};
const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');
const tar = Object.entries(files).flatMap(([name, text]) => {
  const body = Buffer.from(text);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(body.length.toString(8).padStart(11, '0'), 124);
  header[156] = '0'.charCodeAt(0);
  return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
});
const tarGz = zlib.gzipSync(Buffer.concat([...tar, Buffer.alloc(1024)]));
const manifest = {
  version: 'v1', model_id: 'harrier-oss-270m-q4', dimension: 640,
  tarball_sha256: sha(tarGz), tarball_size_bytes: tarGz.length,
  files: Object.entries(files).map(([p, t]) => ({ path: p, sha256: sha(Buffer.from(t)), size: Buffer.byteLength(t) })),
};

const root = process.env.TEST_ROOT;
if (root) {
  // One start of the gateway.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (process.env.OFFLINE) throw new Error('offline');
    const url = String(input);
    if (url.startsWith('https://huggingface.co/')) return new Response('7');
    return new Response(url.endsWith('.json') ? JSON.stringify(manifest) : tarGz);
  }) as typeof fetch;
  configureEmbedder({ cacheRoot: root, rcTag: 'test' });
  const vector = await generateEmbedding('tea');
  console.log(`vector ${vector.length} ${vector[0]}`);
  process.exit(0);
}

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-model-cache-'));
const start = (copy: string, offline: boolean) => {
  const env = { ...process.env, TEST_ROOT: path.join(tmp, 'layout'), HOST_COPY: path.join(tmp, copy), OFFLINE: offline ? '1' : '' };
  return spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { env, encoding: 'utf8' });
};
const first = start('copy-1', false);
assert(first.stdout.includes('vector 640 '), `first start: a vector (${first.stderr.slice(-300)})`);
assert(!fs.existsSync(path.join(tmp, 'copy-1')), 'nothing is downloaded into the temporary copy');
const second = start('copy-2', true);
assert(second.stdout.includes('vector 640 '), `second start with no network: the model comes from disk (${second.stderr.slice(-300)})`);

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
