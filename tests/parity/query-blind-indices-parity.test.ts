/**
 * Query stop-word filter (`generateQueryBlindIndices`) -- WASM/TS leg.
 *
 * Reads `fixtures/query-blind-indices-v1.json` (written by the independent
 * stdlib-Python generator `fixtures/generate-query-blind-indices-v1.py`) and
 * asserts the WASM core reproduces every vector, keeps the write-path
 * `generateBlindIndices` unfiltered, and carries the same stop list.
 *
 * Siblings: rust/totalreclaw-core/src/blind.rs (Rust),
 * tests/parity/test_query_blind_indices_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx query-blind-indices-parity.test.ts
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));
const fx = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'query-blind-indices-v1.json'), 'utf8'));

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

for (const v of fx.vectors) {
  const got = wasm.generateQueryBlindIndices(v.query) as string[];
  check(same(got, v.expected), `query indices: ${v.name}`);
  if (v.fallback_to_unfiltered) {
    check(same(wasm.generateBlindIndices(v.query), v.expected), `fallback equals write path: ${v.name}`);
  }
}

// The write path is not filtered.
const c = fx.unfiltered_contrast;
check(same(wasm.generateBlindIndices(c.query), c.unfiltered), 'generateBlindIndices stays unfiltered');
check((wasm.generateBlindIndices('what') as string[]).includes(sha256('what')), 'write path still indexes "what"');
check(!(wasm.generateQueryBlindIndices(c.query) as string[]).includes(sha256('what')), 'query path drops "what"');

// Stop list: every fixture stop word, alone with a content word, gives only the content word.
const base = wasm.generateBlindIndices('zebra') as string[];
let listOk = true;
for (const w of fx.meta.stop_words as string[]) {
  if (w.length < 2) continue;
  if (!same(wasm.generateQueryBlindIndices(`${w} zebra`), base)) { listOk = false; console.log(`  stop word not dropped: ${w}`); }
}
check(listOk, `all ${fx.meta.stop_word_count} stop words are dropped by the WASM core`);
check(same(wasm.generateQueryBlindIndices('Ananas zebra'), wasm.generateBlindIndices('Ananas zebra')), 'non-stop words are untouched');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
