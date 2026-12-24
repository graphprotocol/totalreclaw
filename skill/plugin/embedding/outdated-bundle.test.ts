/**
 * #1181: the status knows about a download that fails, and an older release's
 * bundle that does not load is replaced without a restart of the gateway. An
 * older bundle that works is used again when the new one cannot be fetched.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { configureEmbedder, embeddingLoadFailed, generateEmbedding, LOAD_FAILED_PREFIX } from './embedding.js';
import { loadEmbedder } from './embedder-loader.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const sha = (b: Buffer): string => crypto.createHash('sha256').update(b).digest('hex');
const g = globalThis as { modelDown?: boolean };
/** A release's two files, for a transformers package with the given code. */
function release(code: string) {
  const files: Record<string, string> = {
    'node_modules/@huggingface/transformers/package.json': JSON.stringify({
      name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
    }),
    'node_modules/@huggingface/transformers/index.mjs': code,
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
  return { tarGz, manifest, pin: sha(Buffer.from(manifest)) };
}
const older = release(`throw new Error('Could not load the sharp module');`);
const current = release(`
export class AutoTokenizer { static async from_pretrained() {
  if (globalThis.modelDown) throw new Error('model address not reached');
  return async () => ({});
} }
export class AutoModel { static async from_pretrained() {
  return async () => ({ sentence_embedding: { data: new Float32Array(640).fill(1) } });
} }
export async function pipeline() {}
`);

let serves: typeof older | null = null; // null: no connection
let asked = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  asked++;
  if (!serves) throw new Error('offline');
  return new Response(String(input).endsWith('.json') ? serves.manifest : serves.tarGz);
}) as typeof fetch;
let ahead = 0;
const now = Date.now;
Date.now = () => now() + ahead;
const lines: string[] = [];
const log = console.error;
console.error = (...a: unknown[]) => { lines.push(a.join(' ')); };
const noted = (): number => lines.filter((l) => l.startsWith(LOAD_FAILED_PREFIX)).length;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 200));
const embed = (isQuery = false): Promise<string> =>
  generateEmbedding('tea', { isQuery }).then(() => 'vector', (e: Error) => `${e.name}: ${e.message}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-embedder-outdated-'));
configureEmbedder({ cacheRoot: root, rcTag: 'new', manifestSha256: current.pin });

assert((await embed(true)).startsWith('EmbedderNotReadyError'), 'no bundle: a search does not wait for it');
await settle();
assert(embeddingLoadFailed(), 'a download that fails in the background is noted for status');
await embed(true);
await settle();
assert(noted() === 1, `the reason is logged once (${noted()})`);

serves = older;
await loadEmbedder({ cacheRoot: root, rcTag: 'old', manifestSha256: older.pin });
serves = null;
assert((await embed()).includes('sharp'), 'no connection: the older bundle is used and does not load');
ahead += 31_000;
const before = asked;
assert((await embed()).includes('sharp') && asked > before, 'the next try asks for the new one, then tries the older one again');
assert(noted() === 2, `a new reason is logged, the same one once (${noted()})`);
serves = current;
ahead += 3_600_000;
assert((await embed(true)).startsWith('EmbedderNotReadyError'), 'a search does not wait for the new one either');
await settle();
assert((await embed(true)) === 'vector', 'the connection is back: the new bundle works, without a restart');
assert(!embeddingLoadFailed(), 'and status stops saying it');

console.error = log;
fs.rmSync(root, { recursive: true, force: true });
console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
