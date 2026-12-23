/**
 * WASM leg of the conversation-date-note vectors.
 *
 * Reads the same file as `rust/totalreclaw-core/src/prompts.rs` and
 * `test_conversation_date_note_parity.py`.
 *
 * Run (build the flat WASM pkg first):
 *   cd rust/totalreclaw-core && wasm-pack build --target nodejs --out-dir pkg --features wasm
 *   cd tests/parity && npx tsx conversation-date-note-parity.test.ts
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
  readFileSync(join(__dirname, 'fixtures', 'conversation-date-note-v1.json'), 'utf-8'),
);

for (const c of fixture.cases) {
  assert.equal(wasm.conversationDateNote(c.date), c.note, JSON.stringify(c.date));
}

console.log(`conversation-date-note parity (WASM): ${fixture.cases.length} cases passed`);
