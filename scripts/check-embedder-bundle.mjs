#!/usr/bin/env node
/**
 * Puts a freshly built embedder bundle through the built plugin: the pinned
 * manifest hash, the manifest's shape, unpacking only the named files, the
 * check of every file, and then embeddings with the libraries from the
 * bundle (this downloads the model). Run after `npm run build` in skill/plugin.
 * Usage: check-embedder-bundle.mjs <dir with tarball + manifest>
 *          [--vectors <file to write>] [--expect <file written elsewhere>]
 * With --expect, each vector must be close to the one of the machine that
 * wrote the file (cosine > 0.999): a vault is read on more than one machine.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { configureEmbedder, generateEmbedding } from '../skill/plugin/dist/embedding/embedding.js';
import { loadEmbedder } from '../skill/plugin/dist/embedding/embedder-loader.js';

const dir = path.resolve(process.argv[2] ?? 'dist/embedder');
const option = (name) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
};
const TEXTS = [
  'The kettle is on.',
  'Ana prefers PostgreSQL over MySQL for new projects.',
  'O meu comboio para o Porto sai às 7h45 de segunda-feira.',
  'const total = items.reduce((sum, item) => sum + item.price, 0);',
];
const cosine = (a, b) => {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return dot / Math.sqrt(aa * bb);
};
const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'embedder-check-'));
// The release does not exist yet: its two files come from `dir`.
const download = globalThis.fetch;
const served = new Set();
globalThis.fetch = async (url, init) => {
  const name = String(url).split('/').pop();
  if (!name.startsWith('embedder-v1.')) return download(url, init);
  served.add(name);
  return new Response(Readable.toWeb(fs.createReadStream(path.join(dir, name))));
};
try {
  configureEmbedder({ cacheRoot, rcTag: 'check' });
  const vectors = [];
  for (const text of TEXTS) vectors.push(await generateEmbedding(text));
  if (served.size !== 2) throw new Error('the bundle was not unpacked');
  if (vectors.some((v) => v.length !== 640 || !v.every(Number.isFinite))) throw new Error('no embedding from the bundle');
  const write = option('vectors');
  if (write) fs.writeFileSync(write, JSON.stringify(vectors));
  const expected = option('expect');
  if (expected) {
    const other = JSON.parse(fs.readFileSync(expected, 'utf8'));
    if (other.length !== vectors.length) throw new Error('the file of expected vectors does not match the texts');
    const close = vectors.map((v, i) => cosine(v, other[i]));
    console.log(`check-embedder-bundle: cosine to the other machine: ${close.map((c) => c.toFixed(6)).join(' ')}`);
    // Written so that NaN fails too.
    if (!close.every((c) => c > 0.999)) throw new Error('the vectors differ from those of the other machine');
  }
  const loaded = await loadEmbedder({ cacheRoot, rcTag: 'check' });
  loaded.cacheRequire('onnxruntime-node');
  console.log(`check-embedder-bundle: OK (${loaded.manifest.files.length} files, ${vectors.length} texts embedded, ${process.platform} ${process.arch})`);
} finally {
  // Windows does not delete a library that this process still holds.
  try { fs.rmSync(cacheRoot, { recursive: true, force: true }); } catch (e) {
    console.log(`check-embedder-bundle: left ${cacheRoot} (${e.code})`);
  }
}
