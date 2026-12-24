#!/usr/bin/env node
/**
 * Puts a freshly built embedder bundle through the built plugin: the pinned
 * manifest hash, the manifest's shape, unpacking only the named files, the
 * check of every file, and then one embedding with the libraries from the
 * bundle (this downloads the model). Run after `npm run build` in skill/plugin.
 * Usage: check-embedder-bundle.mjs <dir with tarball + manifest>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { configureEmbedder, generateEmbedding } from '../skill/plugin/dist/embedding/embedding.js';
import { loadEmbedder } from '../skill/plugin/dist/embedding/embedder-loader.js';

const dir = path.resolve(process.argv[2] ?? 'dist/embedder');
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
  const vector = await generateEmbedding('The kettle is on.');
  if (served.size !== 2) throw new Error('the bundle was not unpacked');
  if (vector.length !== 640 || !vector.every(Number.isFinite)) throw new Error('no embedding from the bundle');
  const loaded = await loadEmbedder({ cacheRoot, rcTag: 'check' });
  loaded.cacheRequire('onnxruntime-node');
  console.log(`check-embedder-bundle: OK (${loaded.manifest.files.length} files, one text embedded)`);
} finally {
  fs.rmSync(cacheRoot, { recursive: true, force: true });
}
