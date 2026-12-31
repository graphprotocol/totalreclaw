// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * A new user whose first sign-in is refused: the start does not fail, the turns
 * are held, and they are read once the sign-in works.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-first-'));
const dir = path.join(home, '.totalreclaw');
fs.mkdirSync(dir);
// Public BIP-39 test vector. No userId: this account was never set up here.
fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
  mnemonic: 'test test test test test test test test test test test junk',
}), { mode: 0o600 });
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_SERVER_URL: 'https://relay.test',
  TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  // Two turns to a read: a chat can be left with a turn that was never looked at.
  TOTALRECLAW_EXTRACT_INTERVAL: '2',
});

let refused = true;
const prompts: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/v1/auth/')) {
    if (refused) return json({ error_code: 'bad_signature' }, 401);
    if (url.endsWith('/challenge')) {
      return json({ domain: 'relay.test', chain_id: 100, nonce: `0x${'ab'.repeat(32)}`, expiry: Math.floor(Date.now() / 1000) + 300 });
    }
    return json({ access_token: 'token-1', expires_in: 86_400 });
  }
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    prompts.push(String(body.messages.at(-1).content));
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x' + '0'.repeat(24) + 'a'.repeat(40) });
  return json({ data: { facts: [] } });
}) as typeof fetch;

const { default: plugin } = await import('../index.js');
const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
const lines: string[] = [];
type Tool = { name: string; execute: (id: string, params: Record<string, unknown>) => Promise<unknown> };
const tools = new Map<string, Tool>();
const log = (line: string) => { lines.push(line); };
const noop = (): void => {};
plugin.register(new Proxy({
  logger: { info: log, warn: log, error: log, debug: noop },
  config: {
    agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
    models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
  },
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: () => undefined } } },
  registerTool: (tool: unknown) => {
    for (const t of [typeof tool === 'function' ? tool({ sessionKey: 'agent:main:test:direct:a' }) : tool].flat()) {
      if (t) tools.set((t as Tool).name, t as Tool);
    }
  }, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) => { hooks.set(name, fn); },
} as Record<string, unknown>, {
  get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined),
}) as never);

const messages: { role: string; content: string }[] = [];
const turn = async (tag: string, sessionKey = 'agent:main:test:direct:a') => {
  messages.push({ role: 'user', content: `${tag} is what I tell you now` }, { role: 'assistant', content: 'Noted.' });
  await hooks.get('agent_end')!({ messages: [...messages], success: true }, { sessionKey });
};

await turn('early');
await turn('early2');
assert.equal(prompts.length, 0);
assert.ok(!lines.some((l) => /agent_end.*failed|extraction failed/i.test(l)), lines.join('\n'));
assert.ok(lines.some((l) => l.includes('Relay registration failed')), lines.join('\n'));
console.log('ok - refused: the start does not fail, nothing is read');

const save = tools.get('memory_save');
assert.ok(save, `tools: ${[...tools.keys()].join(', ')}`);
const answer = JSON.stringify(await save.execute('call-1', { text: 'Remember that the test word is kestrel.' }).catch((e: Error) => e.message));
assert.match(answer, /sign-in/i, answer);
assert.doesNotMatch(answer, /cannot be reached/, answer);
console.log('ok - refused: a save says so');

const recall = async () => JSON.stringify(await hooks.get('before_prompt_build')!(
  { prompt: 'what do you know about kestrels?', messages: [] }, { sessionKey: 'agent:main:test:direct:b' },
));
const told = await recall();
assert.match(told, /sign-in/i, told);
assert.doesNotMatch(told, /TotalReclaw is active|cannot reach/, told);
console.log('ok - refused: the first turn says why, without a welcome');

// A second chat says one turn, too few to be read yet, and then stays quiet.
await turn('quiet', 'agent:main:test:direct:quiet');

// Time is moved, not waited for. Still refused after two hours.
const clock = performance.now.bind(performance);
const wall = Date.now.bind(Date);
let moved = 0;
performance.now = () => clock() + moved;
Date.now = () => wall() + moved;
moved = 121 * 60_000;
await turn('still');
moved = 152 * 60_000;
refused = false;
await turn('later');
await turn('later2');
assert.ok(prompts.at(-1)?.includes('early') && prompts.at(-1)?.includes('later'), lines.slice(-8).join('\n'));
console.log('ok - signed in: the early turns are read');

await turn('again');
assert.notEqual(fs.readFileSync(path.join(dir, 'extract-hook.active'), 'utf8').trim(), '', lines.slice(-6).join('\n'));
console.log('ok - refused for hours: a quiet chat is still marked unread');

console.log('ALL TESTS PASSED');
process.exit(0);
