/**
 * Stop words and keyed tags (internal#573): core gives a stop word no tag, for
 * a write and for a query alike, so a query of stop words only has none and the
 * vault is not searched for it.
 *
 * Run with: npx tsx query-stop-words.test.ts
 */

import { searchTags, stemTags } from './crypto/vault-crypto.js';
import { searchSubgraph } from './subgraph/subgraph-search.js';

let failed = 0;
let n = 0;
function ok(cond: boolean, name: string): void {
  n++;
  if (cond) console.log(`ok ${n} - ${name}`);
  else {
    failed++;
    console.log(`not ok ${n} - ${name}`);
  }
}

const KEY = Buffer.alloc(32, 7);

ok(stemTags('who am I', KEY).length === 0, 'only stop words: no tags');
ok(searchTags('who am I', [], [], KEY).length === 0, 'and none added by a fallback');
ok(stemTags('dog', KEY).every((t) => stemTags('what is my dog name', KEY).includes(t)), 'a query meets the stored tag');

let asked = 0;
globalThis.fetch = (async () => {
  asked++;
  return new Response('{}');
}) as typeof fetch;
ok((await searchSubgraph('0x' + '11'.repeat(20), [], 10, 'aa')).length === 0 && asked === 0, 'no tags: no search request');

console.log(`# ${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
