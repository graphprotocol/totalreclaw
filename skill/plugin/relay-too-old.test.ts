// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * A relay that refuses this client (HTTP 426) is never an empty vault: search,
 * save and automatic recall say to update. Every request carries the index
 * scheme header.
 *
 * Run with: `npx tsx relay-too-old.test.ts`
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-426-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// Public BIP-39 test vector.
fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
  mnemonic: 'test test test test test test test test test test test junk',
  userId: 'u-test',
  salt: Buffer.alloc(32, 1).toString('base64'),
}), { mode: 0o600 });
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'http://relay.test',
  TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
});

const unmarked: string[] = [];
let guarded = 0;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let asked = 0; // model calls
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (url.includes('/v1/auth/')) return new Response('{}', { status: 404 });
  if (url.startsWith('http://llm.test')) {
    asked++;
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (/\/v1\/(subgraph|bundler)/.test(url)) {
    guarded++;
    const headers = new Headers(init?.headers);
    if (headers.get('x-totalreclaw-index-scheme') !== '1') unmarked.push(url);
    return json({ error_code: 'client_unsupported' }, 426);
  }
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + '3'.repeat(40) });
  return json({});
}) as typeof fetch;

const settings = {
  agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
  models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
};
const { default: plugin } = await import('./index.js');
const { TOO_OLD } = await import('./billing/too-old.js');
type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
interface Tool { name: string; execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }> }
const hooks = new Map<string, Hook>();
const tools: Tool[] = [];
const noop = (): void => {};
plugin.register({
  logger: { info: noop, warn: noop, error: noop, debug: noop },
  config: settings,
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: () => undefined } }, config: { current: () => settings } },
  registerTool: (t: Tool | ((ctx: unknown) => Tool)) => tools.push(typeof t === 'function' ? t({ sessionKey: 'agent:main:main' }) : t),
  registerMemoryCapability: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

const call = async (name: string, params: unknown) =>
  (await tools.find((t) => t.name === name)!.execute('c1', params)).content[0].text;
const turn = async (sessionId: string, runId?: string, more: object = {}) =>
  JSON.stringify((await hooks.get('before_prompt_build')!({ prompt: 'where do I live?', messages: [] }, { sessionKey: 'agent:main:main', sessionId, runId, ...more })) ?? null);
const told = TOO_OLD.split('.')[0];

// The first refused read is the turn's own recall: nothing has set the flag yet.
assert.ok((await turn('s1')).includes(told), 'automatic recall says it');
assert.ok(!(await turn('s1')).includes(told), 'once per session');
const searched = await call('memory_search', { query: 'where do I live' });
assert.ok(searched.includes(told), `memory_search says to update: ${searched.slice(0, 300)}`);
assert.ok(!/"results":\s*\[\]/.test(searched), 'not an empty result');
const saved = await call('memory_save', { text: 'I live in Porto' });
assert.ok(saved.includes(told), `memory_save says to update: ${saved.slice(0, 300)}`);
assert.ok(told && TOO_OLD.includes('nothing new is saved'), 'the notice says that nothing is saved');
assert.ok(!(await turn('cron', 'c1', { trigger: 'cron', sessionKey: 'agent:main:cron:job1' })).includes(told), 'no notice in a scheduled job');

// With jobs allowed, so that the hook gets as far as the notice.
fs.mkdirSync(path.join(home, '.totalreclaw'), { recursive: true });
fs.writeFileSync(path.join(home, '.totalreclaw', 'groups.json'), JSON.stringify({ allowed: [], jobs: true }));

// Nor in a job session, or a turn that only the provider marks as a job.
assert.ok(!(await turn('j', 'j1', { sessionKey: 'agent:main:cron:job2' })).includes(told), 'no notice in a job session');
assert.ok(!(await turn('h', 'h1', { sessionKey: 'agent:main:main', messageProvider: 'cron-event' })).includes(told), 'no notice in an event turn');
assert.ok((await turn('p', 'p1')).includes(told), 'a plain turn of a new session still gets it');

// Forget and pin say it too.
const id = '00000000-0000-4000-8000-000000000001';
for (const name of ['memory_forget', 'memory_pin']) {
  const out = await call(name, { memory_id: id });
  assert.ok(out.includes(told), `${name} says to update: ${out.slice(0, 200)}`);
}
// Automatic extraction reads nothing, so nothing is taken as read.
await hooks.get('message_received')!({ content: 'I live in Porto' }, { sessionKey: 'agent:main:main' });
await hooks.get('agent_end')!({ success: true, messages: [{ role: 'user', content: 'I live in Porto' }, { role: 'assistant', content: 'Noted.' }] }, { sessionKey: 'agent:main:main' });
await new Promise((r) => setTimeout(r, 300));
assert.equal(asked, 0, 'no model call');

// `tr` says it.
const { main } = await import('./cli/tr-cli.js');
const exit = process.exit;
const write = process.stderr.write;
let errors = '';
process.argv = ['node', 'tr', 'remember', 'I live in Porto'];
process.exit = (() => { throw new Error('exit'); }) as typeof process.exit;
process.stderr.write = ((chunk: string) => { errors += chunk; return true; }) as typeof process.stderr.write;
await main().catch(() => {});
process.exit = exit;
process.stderr.write = write;
assert.ok(errors.includes(told), `tr says to update: ${errors.slice(0, 300)}`);

// An export says the same, asks once, and does not say to try again. It throws, so no file is written.
const { exportAllFacts } = await import('./cli/tr-cli-export-helper.js');
const before = guarded;
await assert.rejects(exportAllFacts(`0x${'1'.repeat(40)}`, 'ab'.repeat(32), Buffer.alloc(32)), { message: TOO_OLD });
assert.equal(guarded, before + 1, 'not asked twice');

// A run that is built again (a model retry) gets it again.
assert.ok((await turn('s3', 'r1')).includes(told) && (await turn('s3', 'r1')).includes(told), 'again for the same run');
assert.ok(!(await turn('s3', 'r2')).includes(told), 'not for the next run');
assert.ok((await turn('s2')).includes(told), 'and again in the next session');
const { withoutInjectedBlocks } = await import('./extraction/injected-blocks.js');
const line = (JSON.parse(await turn('s4')) as { prependContext: string }).prependContext.split('\n')[0];
assert.equal(withoutInjectedBlocks(`${line}\nmy question`).trim(), 'my question', 'the line is not captured');
assert.ok(guarded > 0, 'the relay was asked');
assert.deepEqual(unmarked, [], 'every request carries the scheme header');

fs.rmSync(home, { recursive: true, force: true });
console.log('relay too old: ok');
process.exit(0);
