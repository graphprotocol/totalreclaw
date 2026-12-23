/**
 * WASM leg of the recalled-memories-as-data vectors (#924).
 *
 * Reads the same file as `rust/totalreclaw-core/src/recall_context.rs` and
 * `test_recall_block_parity.py`.
 *
 * Run (build the flat WASM pkg first):
 *   cd rust/totalreclaw-core && wasm-pack build --target nodejs --out-dir pkg --features wasm
 *   cd tests/parity && npx tsx recall-block-parity.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const wasm = require(
  join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'),
);
const fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'recall-block-v1.json'), 'utf-8'),
);

for (const c of fixture.neutralize_cases) {
  assert.equal(wasm.neutralizeRecallTags(c.input), c.expected, c.name);
}
for (const c of fixture.bad_item_cases) {
  assert.equal(wasm.wrapRecallContext(c.items_json, BigInt(c.now_unix)), c.wrapped, c.name);
}
for (const c of fixture.block_cases) {
  const items = JSON.stringify(c.items);
  const now = BigInt(c.now_unix);
  assert.equal(wasm.wrapRecallContext(items, now), c.wrapped, c.name);
  assert.equal(wasm.formatRecallBlock(items, now), c.block, c.name);
}

console.log(
  `recall-block parity (WASM): ${fixture.neutralize_cases.length} escape cases, ` +
    `${fixture.block_cases.length} block and ${fixture.bad_item_cases.length} bad-item cases passed`,
);
