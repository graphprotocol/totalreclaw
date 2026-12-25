/**
 * A failed start of the embedder (download or model load) is tried again after
 * a short pause, and one load serves every caller.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { configureEmbedder, embeddingLoadFailed, generateEmbedding, prefetchEmbedderBundle } from './embedding.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

// A small bundle: a transformers package whose model load can be told to fail.
const files: Record<string, string> = {
  'node_modules/@huggingface/transformers/package.json': JSON.stringify({
    name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
  }),
  'node_modules/@huggingface/transformers/index.mjs': `
export const env = { remoteHost: 'https://huggingface.co/', fetch: async (url) => { (globalThis.urls ??= []).push(String(url)); } };
export class AutoTokenizer { static async from_pretrained(id, o) {
  if (o?.revision) throw new Error('a revision option would move the cache');
  await env.fetch('https://huggingface.co/' + id + '/resolve/main/tokenizer.json');
  await env.fetch('https://huggingface.co/other/model/resolve/main/config.json');
  return async () => ({});
} }
export class AutoModel { static async from_pretrained(id, o) {
  if (o?.use_external_data_format === false) return {}; // the model file alone, not a load
  globalThis.loads = (globalThis.loads ?? 0) + 1;
  if (globalThis.modelFails) throw new Error('model download failed');
  return async () => ({ sentence_embedding: { data: new Float32Array(640).fill(1) } });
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

let down = true;
let requests = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  requests++;
  if (down) throw new Error('offline');
  return new Response(String(input).endsWith('.json') ? JSON.stringify(manifest) : tarGz);
}) as typeof fetch;
let ahead = 0;
const now = Date.now;
Date.now = () => now() + ahead;
const g = globalThis as { loads?: number; modelFails?: boolean };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-embedder-start-'));
configureEmbedder({ cacheRoot: root, rcTag: 'test' });
const failure = async (): Promise<string> => generateEmbedding('tea').then(() => '', (e: Error) => e.message);

await prefetchEmbedderBundle().catch(() => {});
const background = requests;
await prefetchEmbedderBundle().catch(() => {});
assert(requests === background, 'a background try waits out its own pause');
assert((await failure()).includes('offline') && requests > background, 'a save does not wait out that pause');
const after = requests;
assert((await failure()).includes('offline') && requests === after, 'inside the pause: the same error, no new try');
ahead += 31_000;
assert((await failure()).includes('offline') && requests > after, 'after the pause it tries again');
const second = requests;
ahead += 31_000;
assert((await failure()).includes('offline') && requests === second, 'the pause doubles');
down = false;
g.modelFails = true;
ahead += 61_000;
assert((await failure()).includes('model download failed'), 'the download works, the model load fails');
assert(embeddingLoadFailed(), 'status can say that the model did not load');
g.modelFails = false;
g.loads = 0;
ahead += 121_000;
const both = await Promise.all([generateEmbedding('tea'), generateEmbedding('coffee')]);
assert(both.every((v) => v.length === 640), 'then it works, without a restart');
assert(!embeddingLoadFailed(), 'and status stops saying it');
assert(g.loads === 1, `two callers share one load (${g.loads})`);

const urls = (globalThis as { urls?: string[] }).urls ?? [];
assert(urls.some((u) => /harrier-oss-v1-270m-ONNX\/resolve\/[0-9a-f]{40}\/tokenizer\.json$/.test(u)), 'the model is downloaded from the pinned commit');
assert(urls.includes('https://huggingface.co/other/model/resolve/main/config.json'), 'another model is not touched');

fs.rmSync(root, { recursive: true, force: true });
console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
