/** Run with: npx tsx memory/own-rows.test.ts */
import assert from 'node:assert/strict';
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
