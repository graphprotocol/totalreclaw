#!/usr/bin/env node
/**
 * Puts a freshly built embedder bundle through the built plugin's own loader:
 * the pinned manifest hash, the manifest's shape, unpacking only the named
 * files, and the check of every file. Run after `npm run build` in
 * skill/plugin. Usage: check-embedder-bundle.mjs <dir with tarball + manifest>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { loadEmbedder } from '../skill/plugin/dist/embedding/embedder-loader.js';

const dir = path.resolve(process.argv[2] ?? 'dist/embedder');
const cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'embedder-check-'));
try {
  const loaded = await loadEmbedder({
    cacheRoot,
    rcTag: 'check',
    fetchImpl: async (url) => {
      const name = String(url).split('/').pop();
      return new Response(Readable.toWeb(fs.createReadStream(path.join(dir, name))));
    },
  });
  if (!loaded.wasFetched) throw new Error('the bundle was not unpacked');
  console.log(`check-embedder-bundle: OK (${loaded.manifest.files.length} files)`);
} finally {
  fs.rmSync(cacheRoot, { recursive: true, force: true });
}
