/**
 * Query stop-word filter (plan 2026-12-01, P2). Every path that builds
 * trapdoors from a QUERY uses generateQueryBlindIndices; every path that
 * builds indices for a fact being WRITTEN keeps generateBlindIndices.
 *
 * Run with: npx tsx query-stop-words.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateBlindIndices, generateQueryBlindIndices } from './crypto/vault-crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const INDEX_SRC = fs.readFileSync(path.join(here, 'index.ts'), 'utf8');
const TR_CLI_SRC = fs.readFileSync(path.join(here, 'cli', 'tr-cli.ts'), 'utf8');

let passed = 0;
let failed = 0;
function ok(cond: boolean, name: string): void {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.log(`not ok - ${name}`); }
}
const count = (s: string, needle: string) => s.split(needle).length - 1;

// --- wrapper behaviour (real WASM) ---
{
  const q = generateQueryBlindIndices('what is my dog name');
  const full = generateBlindIndices('what is my dog name');
  const fullSet = new Set(full);
  ok(q.length > 0 && q.length < full.length, 'query list is shorter than the write list');
  ok(q.every((h) => fullSet.has(h)), 'every query trapdoor is a write-side hash');
  ok(generateBlindIndices('dog').every((h) => q.includes(h)), 'rare word trapdoors are kept');
  ok(generateBlindIndices('what').every((h) => !q.includes(h)), 'stop word trapdoors are dropped');
  ok(JSON.stringify(generateQueryBlindIndices('who am I')) === JSON.stringify(generateBlindIndices('who am I')),
    'all-stop-word query keeps the unfiltered list');
  ok(generateBlindIndices('the').every((h) => generateBlindIndices('the dog').includes(h)),
    'write side still indexes stop words');
}

// --- call-site wiring ---
ok(count(INDEX_SRC, 'generateQueryBlindIndices(') === 6, 'index.ts: six query sites use the query function');
ok(/const trapdoors = generateQueryBlindIndices\(queryText\)/.test(INDEX_SRC), 'fetchExistingMemoriesForExtraction');
ok(/const wordTrapdoors = generateQueryBlindIndices\(query\)/.test(INDEX_SRC), 'native memory_search deps');
ok(count(INDEX_SRC, 'const wordTrapdoors = generateQueryBlindIndices(evt.prompt)') === 2, 'both auto-recall hooks');
ok(/\.\.\.generateQueryBlindIndices\(text\),\s*\.\.\.lshBuckets,\s*\.\.\.computeEntityTrapdoors/.test(INDEX_SRC),
  'explicit write gate candidate query (query list only)');
ok(/\.\.\.generateQueryBlindIndices\(fact\.text\),\s*\.\.\.\(embeddingResult\?\.lshBuckets \?\? \[\]\),\s*\.\.\.entityTrapdoors/.test(INDEX_SRC),
  'auto-extraction write gate builds a query-only list');
ok(/loadCandidates: \(\) => \(loaded \?\?= loadWriteCandidates\(gateQueryIndices, logger, tombstonedIds, \{/.test(INDEX_SRC), 'auto sink gate queries with gateQueryIndices');
ok(!INDEX_SRC.includes('loadWriteCandidates(allIndices'), 'no write gate queries with the stored allIndices');
ok(/blindIndices: allIndices,/.test(INDEX_SRC), 'stored payload still uses allIndices');
ok(!/generateBlindIndices\((query|queryText|evt\.prompt)\)/.test(INDEX_SRC), 'no query site left on the write function');
ok(/const blindIndices = generateBlindIndices\(fact\.text\)/.test(INDEX_SRC), 'storeExtractedFacts keeps the write function');
ok(/const wordIndices = generateBlindIndices\(text\)/.test(INDEX_SRC), 'update/pin write path keeps the write function');
ok(!TR_CLI_SRC.includes('generateQueryBlindIndices'), 'tr-cli write paths untouched');

console.log(`# ${passed}/${passed + failed} passed`);
process.exit(failed === 0 ? 0 : 1);
