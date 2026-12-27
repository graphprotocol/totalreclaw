/**
 * internal#573: nothing the plugin ships may hash a word, stem, entity or digest
 * marker, or call a removed unkeyed core function. The patterns are those of
 * `mcp/tests/no-client-hashing-573.test.ts`. Comments are scanned on purpose.
 *
 * Run: npx tsx no-client-hashing-573.test.ts
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

const FORBIDDEN: Array<[string, RegExp]> = [
  ['generateBlindIndices', /\bgenerateBlindIndices\b/],
  ['generateQueryBlindIndices', /\bgenerateQueryBlindIndices\b/],
  ['computeEntityTrapdoor(s)', /computeEntityTrapdoor/],
  ['DIGEST_TRAPDOOR', /DIGEST_TRAPDOOR/],
  ['generateContentFingerprint( (V2 is fine)', /generateContentFingerprint\(/],
  ['generateSearchTrapdoors( (Keyed is fine)', /generateSearchTrapdoors\(/],
  ['generateExpansionTrapdoors', /generateExpansionTrapdoors/],
  ['prepareFact', /prepareFact/],
  ['encodeFactProtobuf( (Keyed( is fine)', /encodeFactProtobuf\(/],
  ['inner.hash(', /inner\.hash\(/],
  ['.hash(new Float64Array', /\.hash\(new Float64Array/],
  ["'entity:' / \"entity:\"", /['"]entity:['"]/],
  ["'stem:'", /['"]stem:['"]/],
  ['type:digest', /type:digest/],
];

/** Every way to hash that is at hand in the plugin. */
const HASHING: Array<[string, RegExp]> = [
  ['createHash', /createHash\(\s*['"]sha-?256['"]/gi],
  ['createHmac', /createHmac\(\s*['"]sha-?256['"]/gi],
  ['hash()', /(?<![\w.])(?:crypto\.)?hash\(\s*['"]sha-?256['"]/gi],
  ['subtle.digest', /subtle\.digest\(/g],
  ['@noble/hashes', /@noble\/hashes/g],
];

/**
 * How often each file hashes for its own use: model downloads, turn and file
 * marks, log labels, a pin confirmation, the pairing page. None of these is sent
 * as a search tag. A new use changes a number here.
 */
const LOCAL_HASHING: Record<string, number> = {
  'embedding/embedder-cache.ts createHash': 1,
  'embedding/embedder-network.ts createHash': 4,
  'extraction/reset-marks.ts createHash': 1,
  'extraction/session-gate.ts createHash': 1,
  'forget/capture-state.ts createHash': 1,
  'forget/guard.ts createHash': 1,
  'forget/ledger.ts createHash': 1,
  'import/import-runtime.ts createHash': 1,
  'index.ts createHash': 2,
  'memory/pin-confirm.ts createHmac': 1,
  'pairing/pair-page.ts createHash': 1,
  'pairing/pair-page.ts subtle.digest': 2,
};

/** Not in the published package (see `files` in package.json). */
const notShipped = (file: string): boolean => file.endsWith('.test.ts') || file === 'pocv2-e2e-test.ts';

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && full !== join(ROOT, 'dist')) out.push(...sources(full));
    } else if (/\.(ts|mjs|cjs|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(relative(ROOT, full));
    }
  }
  return out;
}

const files = sources(ROOT).filter((f) => !notShipped(f));
assert.ok(files.length > 100, `only ${files.length} source files found: the scan looks in the wrong place`);

const hits: string[] = [];
const hashing: Record<string, number> = {};
for (const file of files) {
  const text = readFileSync(join(ROOT, file), 'utf8');
  text.split('\n').forEach((line, i) => {
    for (const [label, re] of FORBIDDEN) if (re.test(line)) hits.push(`${file}:${i + 1} [${label}]`);
  });
  for (const [kind, re] of HASHING) {
    const uses = text.match(re)?.length ?? 0;
    if (uses) hashing[`${file} ${kind}`] = uses;
  }
}

assert.deepEqual(hits, []);
assert.deepEqual(hashing, LOCAL_HASHING, 'hashing uses changed: check that none of them makes a search tag');

// Every pattern can fire: a typo or a dead name fails here.
const samples = [
  'generateBlindIndices(x)', 'generateQueryBlindIndices(q)', 'computeEntityTrapdoors(x)', 'const DIGEST_TRAPDOOR = 1',
  'generateContentFingerprint(a, b)', 'generateSearchTrapdoors(q)', 'generateExpansionTrapdoors(q)', 'prepareFact(x)',
  'encodeFactProtobuf(x)', 'this.inner.hash(e)', 'h.hash(new Float64Array(e))', "'entity:' + n", "'stem:' + s", '// type:digest',
];
for (const [label, re] of FORBIDDEN) assert.ok(samples.some((s) => re.test(s)), label);
const uses = [
  "createHash('sha256')", "createHmac('sha256', key)", "crypto.hash('sha256', x)",
  "await crypto.subtle.digest('SHA-256', x)", "import { sha256 } from '@noble/hashes/sha2.js';",
];
HASHING.forEach(([kind, re], i) => assert.equal(uses[i].match(re)?.length, 1, kind));

console.log(`ok - ${files.length} plugin source files, no client-side hashing of search tags`);
