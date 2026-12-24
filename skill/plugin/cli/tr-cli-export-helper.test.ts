/**
 * An export that cannot read every page is an error, not a short export.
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

// A first page that fails is not "no memories".
globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
await assert.rejects(exportAllFacts(owner, 'k', key), /export could not read/);

// Every page read: the facts come back.
let calls = 0;
globalThis.fetch = (async () =>
  new Response(++calls === 1 ? firstPage : JSON.stringify({ data: { facts: [row(1000)] } }))) as typeof fetch;
assert.equal((await exportAllFacts(owner, 'k', key)).length, 1001);

console.log('tr-cli-export-helper.test: ok');
