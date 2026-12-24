/**
 * #1181: an older release's bundle that works is not given up for one failed
 * model download, and status says nothing while a model is in memory.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { configureEmbedder, embeddingLoadFailed, generateEmbedding, prefetchEmbedderBundle } from './embedding.js';
import { loadEmbedder } from './embedder-loader.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const g = globalThis as { modelDown?: boolean };
const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');
const files: Record<string, string> = {
  'node_modules/@huggingface/transformers/package.json': JSON.stringify({
    name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
  }),
  'node_modules/@huggingface/transformers/index.mjs': `
export class AutoTokenizer { static async from_pretrained() {
  if (globalThis.modelDown) throw new Error('model address not reached');
  return async () => ({});
} }
export class AutoModel { static async from_pretrained() {
  return async () => ({ sentence_embedding: { data: new Float32Array(640).fill(1) } });
} }
export async function pipeline() {}
`,
};
const tar = Object.entries(files).flatMap(([name, text]) => {
  const body = Buffer.from(text);
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(body.length.toString(8).padStart(11, '0'), 124);
  header[156] = '0'.charCodeAt(0);
  return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
});
const tarGz = zlib.gzipSync(Buffer.concat([...tar, Buffer.alloc(1024)]));
const manifest = JSON.stringify({
  version: 'v1', model_id: 'harrier-oss-270m-q4', dimension: 640,
  tarball_sha256: sha(tarGz), tarball_size_bytes: tarGz.length,
  files: Object.entries(files).map(([p, t]) => ({ path: p, sha256: sha(Buffer.from(t)), size: Buffer.byteLength(t) })),
});

let online = true;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (!online) throw new Error('offline');
  return new Response(String(input).endsWith('.json') ? manifest : tarGz);
}) as typeof fetch;
let ahead = 0;
const now = Date.now;
Date.now = () => now() + ahead;
console.error = () => {};
const embed = (): Promise<string> => generateEmbedding('tea').then(() => 'vector', (e: Error) => e.message);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-embedder-old-works-'));
await loadEmbedder({ cacheRoot: root, rcTag: 'old', manifestSha256: sha(Buffer.from(manifest)) });
online = false;
configureEmbedder({ cacheRoot: root, rcTag: 'new', manifestSha256: 'a'.repeat(64) });

g.modelDown = true;
assert((await embed()).includes('model address'), 'the model download fails once');
assert(embeddingLoadFailed(), 'status says it');
g.modelDown = false;
ahead += 31_000;
assert((await embed()) === 'vector', 'the new bundle cannot be fetched: the older one is used again');
assert(!embeddingLoadFailed(), 'and status stops saying it');

fs.rmSync(root, { recursive: true, force: true });
await prefetchEmbedderBundle().catch(() => {});
assert(!embeddingLoadFailed(), 'with the model in memory, a failed download says nothing');

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
