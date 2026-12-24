/**
 * Every client loads the embedding model at the same commit.
 *
 * Run: cd tests/parity && npx tsx model-revision-parity.test.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILES = [
  'skill/plugin/embedding/embedding.ts',
  'mcp/src/subgraph/embedding.ts',
  'client/src/embedding/onnx.ts',
  'python/src/totalreclaw/embedding.py',
  'scripts/build-embedder-bundle.mjs',
];

let failed = 0;
const commits = new Set<string>();
for (const [i, file] of FILES.entries()) {
  const found = readFileSync(join(root, file), 'utf8').match(/\b[0-9a-f]{40}\b/g) ?? [];
  const ok = found.length > 0;
  if (!ok) failed++;
  found.forEach((c) => commits.add(c));
  console.log(`${ok ? 'ok' : 'not ok'} ${i + 1} - ${file} names a commit`);
}
// transformers.js: a `revision` option moves the cache and breaks offline use.
for (const file of FILES.filter((f) => !f.endsWith('.py'))) {
  if (/from_pretrained\([^;]*revision/.test(readFileSync(join(root, file), 'utf8'))) {
    failed++;
    console.log(`not ok - ${file} passes a revision option`);
  }
}
if (commits.size !== 1) failed++;
console.log(`${commits.size === 1 ? 'ok' : 'not ok'} ${FILES.length + 1} - all name the same one (${[...commits].join(', ')})`);
process.exit(failed ? 1 : 0);
