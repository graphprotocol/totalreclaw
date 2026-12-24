/** Run with: npx tsx memory/own-rows.test.ts */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOwnRowFilter } from './own-rows.js';

const rows: Record<string, { text: string; embedding: number[] | null } | null> = {
  same: { text: 'User likes tea.', embedding: null },
  near: { text: 'User likes green tea', embedding: [1, 1] },
  far: { text: 'User has a cat', embedding: [0, 1] },
  bare: { text: 'User has a dog', embedding: null },
  unreadable: null,
};
let reads = 0;
const near = createOwnRowFilter((r: { encryptedBlob: string }) => { reads++; return rows[r.encryptedBlob]; });
const own = Object.keys(rows).map((encryptedBlob) => ({ encryptedBlob }));
const kept = (text: string, embedding: number[] | null) => near(own, { text, embedding }).map((r) => r.encryptedBlob);

assert.deepEqual(kept('user likes TEA', [1, 0]), ['same', 'near']);
assert.deepEqual(kept('user likes tea', null), ['same']);
assert.equal(reads, own.length, 'each row is decoded once');
console.log('ok - own rows that cannot match are left out, and each is decoded once');

// After a forget or a change of the account, nothing decoded is kept.
near.clear();
kept('user likes tea', null);
assert.equal(reads, 2 * own.length);
const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
assert.match(index, /forget\(memoryId, confirmToken\)\.finally\(dropDecoded\)/);
assert.match(index, /encryptionKey = keys\.encryptionKey;\s+dropDecoded\(\);/);
assert.match(index, /const dropDecoded = \(\): void => \{\s+ownRowsNear\.clear\(\);\s+embeddingCache\.clear\(\);/);
assert.match(index, /ownRowsNear\([^;]*?\{\s+\.\.\.incoming, threshold: getStoreDedupThreshold\(\),/);
console.log('ok - a forget and a new account empty what is kept');

// A threshold set below the floor counts: cosine 0.5 is compared then.
const low = createOwnRowFilter(() => ({ text: 'other', embedding: [1, Math.sqrt(3)] }));
const at = (threshold?: number) => low([{ encryptedBlob: 'x' }], { text: 'new', embedding: [1, 0], threshold }).length;
assert.deepEqual([at(), at(0.85), at(0.5)], [0, 0, 1]);
console.log('ok - a lower threshold is used');
