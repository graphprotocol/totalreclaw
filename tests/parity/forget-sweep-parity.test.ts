/**
 * WASM leg of the complete-forget vectors (#934).
 *
 * Reads the same two files as `rust/totalreclaw-core/tests/forget_sweep_parity.rs`
 * and `test_forget_sweep_parity.py`.
 *
 * Run (build the flat WASM pkg first):
 *   cd rust/totalreclaw-core && wasm-pack build --target nodejs --out-dir pkg --features wasm
 *   cd tests/parity && npx tsx forget-sweep-parity.test.ts
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const wasm = require(
  join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'),
);

const load = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf-8'));
const guard = load('forget-guard-v1.json');
const sweep = load('forget-sweep-v1.json');
const J = JSON.stringify;

let passed = 0;
let failed = 0;

function check(got: unknown, expected: unknown, name: string): void {
  if (isDeepStrictEqual(got, expected)) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL ${name}: got ${J(got)}`);
  }
}

for (const c of guard.mention_cases) {
  check(JSON.parse(wasm.mentionsForgotten(c.text, J(c.entries))), c.expected, `mention:${c.name}`);
}
for (const c of guard.note_cases) {
  check(wasm.isForgottenNote(c.text, J(c.entries)), c.expected, `note:${c.name}`);
}
for (const c of guard.unit_cases) {
  check(JSON.parse(wasm.splitUnits(c.text)), c.expected, `unit:${c.name}`);
}
for (const c of guard.write_cases) {
  const out = wasm.checkForgottenWrite(c.text, J(c.embedding), J(c.entries));
  check(JSON.parse(out), c.expected, `write:${c.name}`);
}

type Item = { id: string; dropped?: string[]; kind?: string; pinned?: boolean };
for (const c of sweep.sweep_cases) {
  const plan = JSON.parse(wasm.planForgetSweep(J(c.target), c.target_active, J(c.rows)));
  check(
    {
      unreadable: plan.unreadable,
      weak_target: plan.weak_target,
      tombstone: plan.tombstone,
      rewrite: plan.rewrite.map((r: Item) => ({ id: r.id, dropped: r.dropped })),
      emptied: plan.emptied.map((r: Item) => ({ id: r.id, dropped: r.dropped })),
      remaining: plan.remaining.map((r: Item) => ({ id: r.id, kind: r.kind, pinned: r.pinned })),
      similar: plan.similar.map((r: Item) => r.id),
    },
    c.expected,
    `sweep:${c.name}`,
  );
}
for (const c of sweep.clean_cases) {
  const out = JSON.parse(wasm.cleanSummary(c.blob, J(c.entries)));
  check(out && { dropped: out.dropped, blob: JSON.parse(out.blob) }, c.expected, `clean:${c.name}`);
}
for (const c of sweep.unchanged_clean_cases) {
  const out = JSON.parse(wasm.cleanSummary(c.blob, J(c.entries)));
  check(out, { blob: c.blob, dropped: [] }, `clean_unchanged:${c.name}`);
}
for (const c of sweep.row_kind_cases) {
  check(wasm.rowKind(c.blob), c.expected, `kind:${c.blob}`);
}
for (const c of sweep.row_hits_cases) {
  check(wasm.rowHits(c.blob, J(c.entries)), c.expected, `hits:${c.name}`);
}
for (const c of sweep.rows_hits_cases) {
  check(JSON.parse(wasm.rowsHits(J(c.rows), J(c.entries))), c.expected, `rows:${c.name}`);
}
for (const c of sweep.user_note_cases) {
  check(wasm.forgetUserNote(c.deleted, c.reason ?? undefined), c.expected, `user_note:${c.reason}`);
}
for (const c of sweep.next_step_cases) {
  const out = wasm.forgetNextStep(c.has_remaining, c.has_similar, c.is_summary);
  check(out, c.expected, `next_step:${J(c)}`);
}

for (const c of sweep.plan_output_cases) {
  const plan = JSON.parse(wasm.planForgetSweep(J(c.target), c.target_active, J(c.rows)));
  const blobs = plan.rewrite.map((r: { id: string; blob: string }) => [r.id, JSON.parse(r.blob)]);
  const texts = plan.remaining.map((r: { id: string; text: string }) => [r.id, r.text]);
  check(Object.fromEntries(blobs), c.rewrite_blobs, `plan_blobs:${c.name}`);
  check(Object.fromEntries(texts), c.remaining_text, `plan_texts:${c.name}`);
}

// Large integers survive as text (JSON.parse would round them).
const big = '"n":18446744073709551617';
const cleaned = JSON.parse(
  wasm.cleanSummary(
    `{"text":"We met. User is vegetarian.",${big},"metadata":{"subtype":"session_crystal"}}`,
    J([{ id: 't', text: 'User is vegetarian' }]),
  ),
);
check(cleaned.blob.includes(big), true, 'clean keeps large integers');

// Errors of every function that parses input hold no memory text.
const secret = 'Zyxqvian';
const badEntries = `[{"id":"t","text":"x","embedding":"${secret}"}]`;
const target = J({ id: 't', text: 'User is vegetarian' });
const refusals: [string, () => unknown][] = [
  ['mentions', () => wasm.mentionsForgotten('x', badEntries)],
  ['note', () => wasm.isForgottenNote('x', badEntries)],
  ['write.embedding', () => wasm.checkForgottenWrite('x', `"${secret}"`, '[]')],
  ['write.entries', () => wasm.checkForgottenWrite('x', 'null', badEntries)],
  ['plan.target', () => wasm.planForgetSweep(`{"id":"t","text":"x","embedding":"${secret}"}`, true, '[]')],
  ['plan.rows', () => wasm.planForgetSweep(target, true, `"${secret}"`)],
  ['row_hits', () => wasm.rowHits('x', badEntries)],
  ['rows_hits', () => wasm.rowsHits(`"${secret}"`, '[]')],
  ['clean', () => wasm.cleanSummary('x', badEntries)],
];
for (const [name, call] of refusals) {
  let message = '';
  try {
    call();
  } catch (e) {
    message = String(e);
  }
  check(message !== '' && !message.includes(secret), true, `error holds no memory text: ${name}`);
}

console.log(`forget-sweep parity: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
