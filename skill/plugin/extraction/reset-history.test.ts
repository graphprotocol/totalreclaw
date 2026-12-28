// scanner-sim: allow — test only, not shipped. It sets env vars and replaces the network.
/**
 * OpenClaw 2026.12 hands `before_reset` the whole chat, the sessions that ended
 * earlier too (same session id over `/new`). Only the ending one is read, and
 * summarised. The shape below was recorded on 2026.12.19.
 *
 * Run with: `npx tsx extraction/reset-history.test.ts`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-reset-'));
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
  TOTALRECLAW_EXTRACT_INTERVAL: '10',
});

/** The prompts the model got: the system prompt and the conversation. */
let asked: Array<{ system: string; user: string }> = [];
let down = false;
let downAfter = Infinity;
/** A message with this word is refused every time. */
const REFUSED = 'poison';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.includes('/chat/completions')) {
    if (down || asked.length >= downAfter) return json({ error: { message: 'down' } }, 500);
    if (String(body.messages.at(-1).content).includes(REFUSED)) return json({ error: { message: 'content filter' } }, 400);
    asked.push({ system: String(body.messages[0].content), user: String(body.messages.at(-1).content) });
    return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
  }
  if (url.includes('/v1/billing/status')) {
    return json({ tier: 'pro', free_writes_used: 1, free_writes_limit: 3000, chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
  }
  if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
  if (body.jsonrpc) return json({ jsonrpc: '2.0', id: 1, result: '0x0' });
  return json({ data: { facts: [] } });
}) as typeof fetch;

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const settings = {
  agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
  models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
};
const warned: string[] = [];
const { default: plugin } = await import('../index.js');
type Hook = (event: unknown, ctx: unknown) => Promise<unknown>;
const hooks = new Map<string, Hook>();
const noop = (): void => {};
plugin.register({
  logger: { info: noop, warn: (line: string) => { warned.push(line); }, error: noop, debug: noop },
  config: settings,
  pluginConfig: {},
  runtime: { agent: { session: { getSessionEntry: () => undefined } }, config: { current: () => settings } },
  registerTool: noop, registerService: noop, registerCommand: noop, registerHttpRoute: noop, registerCli: noop,
  on: (name: string, fn: Hook) => { hooks.set(name, fn); },
} as unknown as Parameters<typeof plugin.register>[0]);

let at = 1_798_162_000_000;
/** As the transcript holds them: no id, a timestamp, extra host fields. */
const said = (role: string, content: string) => ({ role, content, timestamp: (at += 1000), __openclaw: {} });
/** The whole chat of the session key: it only grows. */
const chat: unknown[] = [];
const turns = (tag: string) => [1, 2, 3, 4].flatMap((i) => [said('user', `${tag}${i} is what I tell you now`), said('assistant', 'Noted.')]);
const ctx = { sessionKey: 'agent:main:main', sessionId: '3fa613a2' };
async function reset(tag: string): Promise<{ turns: string[]; read: string[]; summarised: string[] }> {
  chat.push(...turns(tag));
  asked = [];
  await hooks.get('before_reset')!({ sessionFile: 'sessions.json', messages: [...chat], reason: 'new' }, ctx);
  const tags = (summary: boolean) => [...new Set(asked
    .filter((a) => /crystallis/i.test(a.user) === summary)
    .flatMap((a) => [...a.user.matchAll(/\b([a-z]+)\d is what/g)].map((m) => m[1])))];
  chat.push(said('user', '/new'), said('assistant', 'New session started.'));
  const turnsRead = asked.filter((a) => !/crystallis/i.test(a.user)).flatMap((a) => [...a.user.matchAll(/\b([a-z]+\d) is what/g)].map((m) => m[1]));
  return { turns: turnsRead, read: tags(false), summarised: tags(true) };
}

for (const tag of ['first', 'second', 'third']) {
  const got = await reset(tag);
  assert(got.read.join() === tag, `the ${tag} session: only its turns are read (${got.read})`);
  assert(got.summarised.join() === tag, `and only they are summarised (${got.summarised})`);
  // Each turn once, in order. The very first reset of a process takes the last 6 messages.
  const want = [1, 2, 3, 4].slice(tag === 'first' ? 1 : 0).map((i) => tag + i);
  assert(got.turns.join() === want.join(), `each turn once, in order (${got.turns})`);
}
// A session that ends while there is no model is read by the next reset.
const provider = settings.models.providers.zai;
provider.apiKey = '';
assert((await reset('nomodel')).read.join() === '', 'without a model nothing is read');
provider.apiKey = 'test-key';
assert((await reset('back')).read.join() === 'nomodel,back', 'the next reset reads that session too');

// The model answers with an error: the next reset reads that session again.
down = true;
await reset('outage');
down = false;
assert((await reset('after')).read.join() === 'outage,after', 'a session the model failed on is read by the next reset');

// The model fails after the first part: the mark does not move past what was not read.
const big = 'word '.repeat(2000);
for (let i = 1; i <= 6; i++) chat.push(said('user', `part${i} is what ${big}`), said('assistant', 'Noted.'));
const partsRead = () => new Set(asked.filter((a) => !/crystallis/i.test(a.user)).flatMap((a) => [...a.user.matchAll(/part\d(?= is what)/g)].map((m) => m[0])));
asked = [];
downAfter = 1;
await hooks.get('before_reset')!({ messages: [...chat], reason: 'new' }, ctx);
await new Promise((r) => setTimeout(r, 300));
const firstParts = partsRead();
downAfter = Infinity;
chat.push(said('user', '/new'), said('assistant', 'New session started.'));
asked = [];
await hooks.get('before_reset')!({ messages: [...chat], reason: 'new' }, ctx);
await new Promise((r) => setTimeout(r, 1500));
const all = new Set([...firstParts, ...partsRead()]);
assert(firstParts.size > 0 && all.size === 6, `what failed after the first part is read by the next reset (${firstParts.size} then ${all.size} of 6)`);
chat.push(said('user', '/new'), said('assistant', 'New session started.'));

// A message the provider refuses every time holds back no later session.
chat.push(said('user', `${REFUSED} is in this one`), said('assistant', 'Noted.'));
await hooks.get('before_reset')!({ messages: [...chat], reason: 'new' }, ctx);
chat.push(said('user', '/new'), said('assistant', 'New session started.'));
await reset('held');
assert(warned.some((l) => /failed twice at the same place; \d+ messages given up/.test(l)), 'the log says what is given up');
const freed = await reset('free');
assert(freed.read.join() === 'held,free', `after two failures at the same place the mark moves past it (${freed.read})`);

// Long turns that no `agent_end` noted (an import ran): all of them are read,
// though the mark in memory is from the session before.
const long = 'word '.repeat(700);
for (let i = 1; i <= 12; i++) chat.push(said('user', `long${i} is what ${long}`), said('assistant', 'Noted.'));
asked = [];
await hooks.get('before_reset')!({ messages: [...chat], reason: 'new' }, ctx);
await new Promise((r) => setTimeout(r, 1500));
const seen = new Set(asked.filter((a) => !/crystallis/i.test(a.user)).flatMap((a) => [...a.user.matchAll(/long\d+(?= is what)/g)].map((m) => m[0])));
assert(seen.size === 12, `every turn of a long session without agent_end is read (${seen.size} of 12)`);
chat.push(said('user', '/new'), said('assistant', 'New session started.'));

// Sessions of one turn whose reply is the same word: each is read.
for (const tag of ['solo', 'duo', 'trio']) {
  chat.push(said('user', `${tag}1 is what I tell you now`), said('assistant', 'done'));
  asked = [];
  await hooks.get('before_reset')!({ messages: [...chat], reason: 'new' }, ctx);
  assert(asked.some((a) => !/crystallis/i.test(a.user) && a.user.includes(`${tag}1 is what`)), `a one-turn session with a common reply is read (${tag})`);
  chat.push(said('user', '/new'), said('assistant', 'New session started.'));
  chat.length -= 2; // 9.2 adds no such lines
}

// The clock of the host goes back: what is new is still read.
at -= 1_000_000;
assert((await reset('earlier')).read.join() === 'earlier', 'a clock that goes back loses nothing');

const { sinceLastReset } = await import('./reset-marks.js');
const marks = path.join(home, 'unit-marks.json');
const bare = (...texts: string[]) => texts.map((content) => ({ role: 'user', content }));
const same = (role: string, content: string) => ({ role, content, timestamp: 5 });
const rest = (session: string, history: unknown[]) => {
  const part = sinceLastReset(marks, session, history);
  part.taken();
  return part.messages.map((m) => (m as { content: string }).content).join();
};
assert(rest('n', bare('a', 'ok')) === 'a,ok' && rest('n', bare('a', 'ok', 'b', 'ok')) === 'b,ok', 'messages without a time: found by their place');
const one = [same('user', 'a'), same('assistant', 'ok')];
assert(rest('s', one) === 'a,ok' && rest('s', [...one, same('user', 'b')]) === 'b', 'messages of one and the same time');
assert(rest('s', [same('user', 'c'), same('assistant', 'ok then')]) === 'c,ok then', 'a history without the marked messages is read whole');
assert(rest('p', bare('a', 'b', 'c')) === 'a,b,c' && rest('p', bare('a', 'b', 'c (changed)', 'd')) === 'c (changed),d', 'a changed last message: the one before marks the place');

const file = path.join(dir, 'reset-marks.json');
assert(!/first|agent:main/.test(fs.readFileSync(file, 'utf8')), 'the file on disk holds no chat text and no session key');
assert((fs.statSync(file).mode & 0o777) === 0o600, 'and only the owner reads it');

console.log(`1..${passed + failed}`);
fs.rmSync(home, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
