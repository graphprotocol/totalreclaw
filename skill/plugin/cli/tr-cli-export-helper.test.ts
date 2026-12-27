/**
 * An export that cannot read every page is an error, not a short export, and
 * memories that cannot be decrypted are never left out without a word.
 *
 * Run with: npx tsx cli/tr-cli-export-helper.test.ts
 */
import assert from 'node:assert/strict';
import { exportAllFacts } from './tr-cli-export-helper.js';
import { encrypt } from '../crypto/crypto.js';

const key = Buffer.alloc(32, 7);
const owner = '0x' + '11'.repeat(20);
const row = (i: number) => ({
  id: `id-${String(i).padStart(4, '0')}`,
  encryptedBlob: '0x' + Buffer.from(encrypt(JSON.stringify({ text: `t${i}` }), key), 'base64').toString('hex'),
  timestamp: '1700000000',
});
const firstPage = JSON.stringify({ data: { facts: Array.from({ length: 1000 }, (_, i) => row(i)) } });

async function failsWith(second: () => Response, label: string): Promise<void> {
  let calls = 0;
  globalThis.fetch = (async () => (++calls === 1 ? new Response(firstPage) : second())) as typeof fetch;
  await assert.rejects(exportAllFacts(owner, 'k', key), /export could not read/, label);
}

await failsWith(() => new Response('SENTINEL', { status: 500 }), 'HTTP error');
await failsWith(() => new Response(JSON.stringify({ errors: [{ message: 'x' }] })), 'query error');
await failsWith(() => new Response(JSON.stringify({ data: {} })), 'no facts field');
await failsWith(() => { throw new Error('offline'); }, 'network error');
globalThis.fetch = (async () => {
  throw new TypeError('fetch failed SENTINEL', { cause: { code: 'ENOTFOUND' } });
}) as typeof fetch;
await assert.rejects(exportAllFacts(owner, 'k', key), (e: Error) =>
  e.message.includes('the request failed: ENOTFOUND') && !e.message.includes('SENTINEL'));

// A first page that fails is not "no memories".
globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
await assert.rejects(exportAllFacts(owner, 'k', key), /export could not read/);

// Every page read: the facts come back.
// Second page, the empty one, then the newest rows again.
const later = [[row(1000)], [], [row(1000)]].map((facts) => JSON.stringify({ data: { facts } }));
let calls = 0;
globalThis.fetch = (async () => new Response(++calls === 1 ? firstPage : later[calls - 2])) as typeof fetch;
const whole = await exportAllFacts(owner, 'k', key);
assert.equal(whole.facts.length, 1001);
assert.equal(whole.unreadable, 0);

// Memories that cannot be decrypted are counted.
const bad = (i: number) => ({ ...row(i), encryptedBlob: '0x' + 'ab'.repeat(48) });
// One page of rows, then the empty page that ends the read.
const page = (facts: unknown[]) => {
  let asked = 0;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: { facts: asked++ ? [] : facts } }))) as typeof fetch;
};
page([row(1), bad(2), bad(3)]);
const part = await exportAllFacts(owner, 'k', key);
assert.deepEqual([part.facts.map((f) => f.text), part.unreadable], [['t1'], 2]);

// Not one can be decrypted: an error, not an empty list.
page([bad(1), bad(2)]);
await assert.rejects(exportAllFacts(owner, 'k', key), /could not decrypt any of the 2 memories/);

// An empty vault stays an empty list.
page([]);
assert.deepEqual(await exportAllFacts(owner, 'k', key), { facts: [], unreadable: 0, changed: false, forgottenLeftOut: 0 });

console.log('tr-cli-export-helper.test: ok');
