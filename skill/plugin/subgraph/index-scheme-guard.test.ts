/**
 * A stored memory is written again (pin, unpin, retype, set scope) only when it
 * is confirmed to carry keyed tags (internal#573).
 *
 * Run with: `npx tsx subgraph/index-scheme-guard.test.ts`
 */
import assert from 'node:assert/strict';

import { assertKeyedFact, INDEX_SCHEME_UNCONFIRMED_MSG } from './subgraph-search.js';

const owner = '0x' + '11'.repeat(20);
const id = '00000000-0000-4000-8000-000000000001';
const rows = (extra: object) => ({ data: { facts: [{ id, owner, isActive: true, ...extra }] } });
let answer: () => Response;
globalThis.fetch = (async () => answer()) as typeof fetch;
const check = (body: unknown, status = 200) => {
  answer = () => new Response(JSON.stringify(body), { status });
  return assertKeyedFact(owner, id, 'aa');
};

await check(rows({ indexScheme: 1 }));
for (const [body, status] of [
  [rows({ indexScheme: 0 }), 200],
  [rows({}), 200],
  [{ errors: [{ message: 'Type `Fact` has no field `indexScheme`' }] }, 200],
  [{ data: { facts: [] } }, 200],
  [{}, 503],
] as const) {
  await assert.rejects(check(body, status), { message: INDEX_SCHEME_UNCONFIRMED_MSG }, JSON.stringify(body));
}
console.log('index scheme guard: ok');
process.exit(0);
