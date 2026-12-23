/**
 * Same-fact judge cross-language parity test (TypeScript / WASM side).
 *
 * Loads `fixtures/same-fact-judge-v1.json` (written by
 * `fixtures/generate-same-fact-judge-v1.py`) and checks the WASM exports
 * `judgePrompt`, `parseJudgeAnswer`, `planJudgedWrite`, `resolveJudgedWrite`,
 * `planForgetJudge` and `resolveForgetJudge` against every case. Siblings:
 * Rust `rust/totalreclaw-core/src/same_fact_judge.rs`
 * (`tests::parity_fixture_vectors`) and Python
 * `python/tests/test_same_fact_judge_parity.py`.
 *
 * Run (build the flat WASM pkg first):
 *   cd rust/totalreclaw-core && wasm-pack build --target nodejs --out-dir pkg --features wasm
 *   cd tests/parity && npx tsx same-fact-judge-parity.test.ts
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const wasm = require(
  join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'),
) as {
  judgePrompt: (existing: string, candidate: string) => string;
  parseJudgeAnswer: (raw: string) => string;
  planJudgedWrite: (text: string, embeddingJson: string, candidatesJson: string) => string;
  resolveJudgedWrite: (text: string, planJson: string, verdictsJson: string) => string;
  planForgetJudge: (text: string, embeddingJson: string, entriesJson: string) => string;
  resolveForgetJudge: (planJson: string, verdictsJson: string) => string;
};

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

interface Fixture {
  eval_pair: { existing: string; candidate: string; system: string; user: string };
  prompt: { name: string; existing: string; candidate: string; system: string; user: string }[];
  parse: { raw: string; expected: string | null }[];
  update_check: {
    prompt: { name: string; existing: string; candidate: string; system: string; user: string }[];
    parse: { raw: string; expected: string | null }[];
  };
  plan_write: { name: string; text: string; embedding: Json; candidates: Json; expected: Json }[];
  resolve_write: { name: string; text: string; plan: Json; verdicts: Json; expected: Json }[];
  plan_forget: { name: string; text: string; embedding: Json; entries: Json; expected: Json }[];
  resolve_forget: { name: string; plan: Json; verdicts: Json; expected: Json }[];
}

const fixture: Fixture = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'same-fact-judge-v1.json'), 'utf8'),
);

let passed = 0;
let failed = 0;

function check(ok: boolean, label: string, detail = ''): void {
  if (ok) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL [${label}]${detail}`);
  }
}

/** Structural equality; numbers compare within 1e-6 (cosines). */
function same(a: Json, b: Json): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) < 1e-6;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => k in b && same(a[k], b[k]));
  }
  return a === b;
}

function throws(fn: () => unknown): boolean {
  try {
    fn();
  } catch {
    return true;
  }
  return false;
}

const ev = fixture.eval_pair;
const evGot = JSON.parse(wasm.judgePrompt(ev.existing, ev.candidate));
check(evGot.system === ev.system, 'eval system prompt drifted');
check(evGot.user === ev.user, 'eval user prompt drifted');

for (const c of fixture.prompt) {
  const got = JSON.parse(wasm.judgePrompt(c.existing, c.candidate));
  check(got.system === c.system, `prompt ${c.name}: system`);
  check(got.user === c.user, `prompt ${c.name}: user`);
}

for (const c of fixture.parse) {
  const got = JSON.parse(wasm.parseJudgeAnswer(c.raw));
  check(got === c.expected, `parse ${JSON.stringify(c.raw)}`, ` — got ${got}, want ${c.expected}`);
}

for (const c of fixture.update_check.prompt) {
  const got = JSON.parse(wasm.updateCheckPrompt(c.existing, c.candidate));
  check(got.system === c.system && got.user === c.user, `update check prompt ${c.name}`);
}
for (const c of fixture.update_check.parse) {
  const got = JSON.parse(wasm.parseUpdateCheck(c.raw));
  check(got === c.expected, `update check reply ${JSON.stringify(c.raw)}`, ` — got ${got}, want ${c.expected}`);
}

for (const c of fixture.plan_write) {
  const got = JSON.parse(wasm.planJudgedWrite(c.text, JSON.stringify(c.embedding), JSON.stringify(c.candidates)));
  check(same(got, c.expected), `plan_write ${c.name}`, ` — got ${JSON.stringify(got)}`);
}

for (const c of fixture.resolve_write) {
  const got = JSON.parse(wasm.resolveJudgedWrite(c.text, JSON.stringify(c.plan), JSON.stringify(c.verdicts)));
  check(same(got, c.expected), `resolve_write ${c.name}`, ` — got ${JSON.stringify(got)}`);
}

for (const c of fixture.plan_forget) {
  const got = JSON.parse(wasm.planForgetJudge(c.text, JSON.stringify(c.embedding), JSON.stringify(c.entries)));
  check(same(got, c.expected), `plan_forget ${c.name}`, ` — got ${JSON.stringify(got)}`);
}

for (const c of fixture.resolve_forget) {
  const got = JSON.parse(wasm.resolveForgetJudge(JSON.stringify(c.plan), JSON.stringify(c.verdicts)));
  check(same(got, c.expected), `resolve_forget ${c.name}`, ` — got ${JSON.stringify(got)}`);
}

check(throws(() => wasm.planJudgedWrite('t', 'nope', '[]')), 'malformed embedding throws');
check(throws(() => wasm.planJudgedWrite('t', '[]', '{}')), 'malformed candidates throws');
check(throws(() => wasm.resolveJudgedWrite('t', '{}', '[]')), 'malformed plan throws');
check(throws(() => wasm.planForgetJudge('t', '[]', '{}')), 'malformed entries throws');
check(throws(() => wasm.resolveForgetJudge('{}', '[]')), 'malformed forget plan throws');

console.log('\n========================================');
console.log(`same-fact-judge TS/WASM parity: ${passed}/${passed + failed} assertions passed`);
console.log('========================================');
if (failed > 0) {
  console.error(`FAIL: ${failed} assertion(s) failed`);
  process.exit(1);
}
console.log('PASS: same-fact-judge-v1 vectors match between Rust (canonical) and WASM');
