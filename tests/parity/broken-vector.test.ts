/**
 * A stored vector with a number that is not finite reaches core as `null`
 * (`JSON.stringify`). One such row must not stop the whole call.
 * PyO3 leg: tests/parity/test_broken_vector.py.
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx broken-vector.test.ts
 */
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));

const query = new Float32Array([1, 0]);
for (const bad of [NaN, Infinity, -Infinity]) {
  const rows = JSON.stringify([
    { id: 'a', text: 'tea time', embedding: [1, 0], timestamp: '1' },
    { id: 'b', text: 'tea pot', embedding: [bad, 1], timestamp: '1' },
  ]);
  for (const results of [
    wasm.rerank('pot', query, rows, 2),
    wasm.rerankWithConfig('pot', query, rows, 2, true, 1.5),
  ]) {
    const broken = results.find((r: { id: string }) => r.id === 'b');
    assert.equal(results.length, 2);
    assert.equal(broken.cosine_score, 0);
    assert.ok(broken.bm25_score > 0);
  }
  const entries = JSON.stringify([{ id: 'b', embedding: [bad, 1] }]);
  assert.ok(!wasm.findBestNearDuplicate('[1,0]', entries, 0.85));
  const broken = JSON.stringify([{ id: 'b', text: 'tea pot', embedding: [bad, 1] }]);
  assert.ok(wasm.decideWrite('green tea', '[0,1]', broken, 'auto').includes('"action":"store"'));
  // The sweep reads NaN (JSON null) as "unknown", not as "not close".
  assert.ok(Number.isNaN(wasm.cosineSimilarity(new Float32Array([bad, 1]), query)));
}
console.log('broken-vector.test OK');
