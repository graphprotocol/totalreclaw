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

await check('an agent shell is no terminal of the user, also with a TTY', async () => {
  const { isTTY: stdin } = process.stdin;
  const { isTTY: stderr } = process.stderr;
  process.stdin.isTTY = true;
  process.stderr.isTTY = true;
  try {
    for (const marker of ['exec', 'acp-client', '']) {
      process.env.OPENCLAW_SHELL = marker;
      assert.equal(await askImportConsent('t'), 'no-terminal', marker);
    }
  } finally {
    delete process.env.OPENCLAW_SHELL;
    process.stdin.isTTY = stdin;
    process.stderr.isTTY = stderr;
  }
});

const { initLLMClient } = await import('../llm/llm-client.js');
const { modelTarget } = await import('../llm/model-target.js');
const use = (baseUrl: string) =>
  initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey: 'test', baseUrl, model: 'm-1' } } } } as never);

await check('the provider is named by host and model, or not at all', () => {
  use('http://api.example.test:8312/v1');
  assert.deepEqual(modelTarget(), { host: 'api.example.test:8312', label: 'your configured model provider (api.example.test:8312, model m-1)' });
  use('not an address');
  assert.equal(modelTarget(), null);
  // The call through OpenClaw: named by the provider of the main model, so another one asks again.
  initLLMClient({ primaryModel: 'openai/gpt-5', hostComplete: async () => ({}) });
  assert.deepEqual(modelTarget(), { host: 'openclaw-main-model (openai)', label: 'the provider of your main model in OpenClaw (openai)' });
});
