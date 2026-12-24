/**
 * `openclaw totalreclaw import` says where the text goes and asks first.
 * Run with: npx tsx import/import-consent.test.ts
 */
import assert from 'node:assert/strict';
import { askImportConsent, consentText } from './import-consent.js';

let passed = 0;
async function check(name: string, run: () => unknown): Promise<void> {
  await run();
  console.log(`ok ${++passed} - ${name}`);
}

const target = 'your configured model provider (api.example.test)';
await check('a conversation import names the count, the provider and host, and the encryption', () => {
  const text = consentText({ conversations: 3, total_chunks: 5, total_messages: 80 }, 'chatgpt', target);
  assert.match(text, /3 conversations \(80 messages\)/);
  assert.match(text, /api\.example\.test/);
  assert.match(text, /encrypted/);
  assert.match(consentText({ total_chunks: 1, total_messages: 4 }, 'claude', target), /1 part of your conversations \(4 messages\)/);
  assert.match(consentText({ total_found: 7 }, 'mem0', target), /7 memories from mem0.*may get their text/s);
});

const terminal = (answer: string) => ({ isTTY: true, ask: async () => answer });
await check('only a typed yes starts it', async () => {
  for (const yes of ['y', 'Y', ' yes ']) assert.equal(await askImportConsent('t', terminal(yes)), 'yes');
  for (const no of ['', 'n', 'no', 'yess', 'ja']) assert.equal(await askImportConsent('t', terminal(no)), 'no');
});

await check('without a terminal nothing is asked', async () => {
  const io = { isTTY: false, ask: async () => assert.fail('asked') as never };
  assert.equal(await askImportConsent('t', io), 'no-terminal');
});
