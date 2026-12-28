// scanner-sim: allow (test only; not in the npm package)
/**
 * The sensitive-data check (#1095) through the plugin's real store path: the
 * shared corpus through `tr import` (an automatic write) and through the real
 * `memory_save`, against a fake relay. Uses the public BIP-39 test phrase.
 * Run with: npx tsx memory/sensitive-store.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'tr-pii-'));
process.env.HOME = home;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(home, 'credentials.json');
process.env.TOTALRECLAW_RECOVERY_PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
process.env.TOTALRECLAW_SERVER_URL = 'http://relay.test';
process.env.TOTALRECLAW_RPC_URL = 'http://rpc.test';

let onSponsor = (): void => {};
let sends = 0;

globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const rpc = (result: unknown) => json({ jsonrpc: '2.0', id: 1, result });
  const word = `0x${'0'.repeat(24)}${'a'.repeat(40)}`;
  if (url.host === 'rpc.test') {
    return rpc(JSON.parse(String(init?.body)).method === 'eth_getCode' ? '0x60' : word);
  }
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  if (url.pathname === '/v1/register') return json({ success: true, user_id: 'u1' });
  if (url.pathname.startsWith('/v1/billing')) return json({ tier: 'pro', free_writes_used: 0, free_writes_limit: 250, chain_id: 100, data_edge_address: '0x2222222222222222222222222222222222222222' });
  if (url.pathname === '/v1/bundler') {
    const { method } = JSON.parse(String(init?.body));
    if (method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (method === 'eth_call') return rpc('0x0');
    if (method === 'pm_sponsorUserOperation') {
      onSponsor();
      return rpc({
        callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
        paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x',
        paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
      });
    }
    if (method === 'eth_sendUserOperation') { sends++; return rpc(`0x${'1'.repeat(64)}`); }
    return rpc({ success: true, receipt: { transactionHash: `0x${'2'.repeat(64)}`, status: '0x1' } });
  }
  return json({ data: { facts: [], blindIndexes: [], globalStates: [] } });
}) as typeof fetch;

// Everything written to a log, to check that no value is in one.
const logged: string[] = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
}
const say = (line: string) => process.stdout.write(`${line}\n`);
const realNow = Date.now.bind(Date);
let skew = 0;
Date.now = () => realNow() + skew;

const { default: plugin } = await import('../index.js');

interface Tool { name: string; execute: (id: string, params: unknown) => Promise<unknown> }
const tools: Tool[] = [];
const noop = () => {};
plugin.register(new Proxy(
  {
    logger: { info: (m: string) => logged.push(m), warn: (m: string) => logged.push(m), error: (m: string) => logged.push(m), debug: noop },
    config: {},
    pluginConfig: {},
    // The command line session: a direct chat of the owner.
    runtime: { agent: { session: { getSessionEntry: () => undefined } } },
    on: noop,
    registerTool: (t: Tool | ((ctx: unknown) => Tool)) => tools.push(typeof t === 'function' ? t({ sessionKey: 'agent:main:main' }) : t),
  } as Record<string, unknown>,
  { get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined) },
) as never);
const save = tools.find((t) => t.name === 'memory_save')!;

const { ConfirmationStore } = await import('./pin-confirm.js');
const { handlePluginImportFrom } = await import('../import/import-runtime.js');
const { pinConfirmations } = await import('./pin-confirm.js');
const { _setPiiFilterForTests } = await import('../forget/pii-check.js');

interface Item { id: string; expect: 'allow' | 'block' | 'flag'; text: string }
const corpus = (JSON.parse(readFileSync(new URL('../../../tests/parity/pii/corpus.json', import.meta.url), 'utf8')) as { items: Item[] }).items;
const logger = { info: (m: string) => logged.push(m), warn: (m: string) => logged.push(m), error: (m: string) => logged.push(m), debug: noop };

const save_ = async (params: Record<string, unknown>) => {
  const out = await save.execute('c1', params) as { details?: unknown; content: Array<{ text: string }> };
  return JSON.parse(out.content[0].text) as Record<string, any>;
};
const importTexts = async (texts: string[]) => handlePluginImportFrom(
  { source: 'mem0', content: JSON.stringify(texts.map((memory, i) => ({ id: String(i), memory }))), disclosure_confirmed: true },
  logger,
) as Promise<Record<string, any>>;
const noValueIn = (lines: string, texts: string[]) => {
  for (const text of texts) assert.ok(!lines.includes(text), 'a screened text is in a log or an answer');
};

let failed = 0;
const check = async (name: string, fn: () => Promise<void>) => {
  logged.length = 0;
  try {
    await fn();
    say(`ok - ${name}`);
  } catch (err) {
    failed++;
    say(`not ok - ${name}: ${String(err).slice(0, 600)}\n${logged.slice(-8).join('\n').slice(0, 1500)}`);
  }
};
const blocked = corpus.filter((i) => i.expect === 'block');
const flagged = corpus.filter((i) => i.expect === 'flag');
const allowed = corpus.filter((i) => i.expect === 'allow');

// First: this pairs the plugin, which the import needs.
await check('memory_save stores an allowed text', async () => {
  const before = sends;
  await save_({ text: allowed[0].text, force: true });
  assert.equal(sends, before + 1);
});

await check('an automatic write stores only what the filter allows', async () => {
  const out = await importTexts(corpus.map((i) => i.text));
  // allowed[0] is stored above: the same text is not stored again.
  assert.equal(out.imported, allowed.length - 1, JSON.stringify(out).slice(0, 400));
  noValueIn(logged.join('\n') + JSON.stringify(out), [...blocked, ...flagged].map((i) => i.text));
});

await check('memory_save asks about every blocked text and sends nothing', async () => {
  const before = sends;
  for (const item of blocked) {
    const out = await save_({ text: item.text });
    assert.equal(out.action, 'confirmation_required', item.id);
    assert.equal(out.blocked, 'sensitive', item.id);
    noValueIn(JSON.stringify(out), [item.text]);
  }
  assert.equal(sends, before);
  noValueIn(logged.join('\n'), blocked.map((i) => i.text));
});

await check('a yes counts only after a new message from the user, once', async () => {
  const before = sends;
  const card = { text: 'My card is 4111 1111 1111 1111' };
  const first = await save_(card);
  const yes = { ...card, allow_sensitive: true, confirm_token: first.confirm_token };
  skew += 6000;
  const tooSoon = await save_(yes);
  assert.equal(tooSoon.action, 'confirmation_required');
  assert.equal(sends, before);
  pinConfirmations.noteUserTurn();
  skew += 6000;
  const stored = await save_({ ...yes, confirm_token: tooSoon.confirm_token });
  assert.equal(stored.stored, 1, JSON.stringify(stored));
  assert.equal(sends, before + 1);
  const again = await save_({ ...card, allow_sensitive: true, force: true });
  assert.equal(again.action, 'confirmation_required');
  assert.equal(sends, before + 1);
});

await check('a token without allow_sensitive stores nothing', async () => {
  const before = sends;
  const card = { text: 'My card is 5555 5555 5555 4444' };
  const first = await save_(card);
  pinConfirmations.noteUserTurn();
  skew += 6000;
  assert.equal((await save_({ ...card, confirm_token: first.confirm_token })).action, 'confirmation_required');
  assert.equal(sends, before);
});

await check('the reason and the entity names are checked, also read together', async () => {
  const before = sends;
  for (const params of [
    { text: 'User pays by card', reasoning: 'the card is 4111 1111 1111 1111' },
    { text: 'User pays by card', entities: [{ name: '4111 1111 1111 1111', type: 'concept' }] },
  ]) {
    assert.equal((await save_(params)).action, 'confirmation_required');
  }
  assert.equal(sends, before);
});

await check('if the filter fails, an automatic write is left out with a count', async () => {
  _setPiiFilterForTests(() => { throw new Error('boom'); });
  try {
    const before = sends;
    const out = await importTexts(['User likes long walks', 'User likes oat milk']);
    assert.equal(out.imported, 0, JSON.stringify(out));
    assert.equal(sends, before);
    assert.match(logged.join('\n'), /left out 2 memor[^\n]*filter_error/);
  } finally {
    _setPiiFilterForTests(null);
  }
});

await check('if the filter fails, memory_save says so', async () => {
  _setPiiFilterForTests(() => { throw new Error('boom'); });
  try {
    const out = await save_({ text: 'User keeps bees', force: true });
    assert.equal(out.stored, 1, JSON.stringify(out));
    assert.match(String(out.sensitive_check), /could not run/);
  } finally {
    _setPiiFilterForTests(null);
  }
});

await check('a summary is checked as a whole', async () => {
  const { screenAutomatic } = await import('./sensitive.js');
  const summary = (text: string, key_outcomes: string[]) => ({
    text, type: 'summary' as const, importance: 8, action: 'ADD' as const,
    crystalMetadata: { subtype: 'session_crystal' as const, key_outcomes, open_threads: [], lessons: [] },
  });
  const quiet = () => {};
  const one = screenAutomatic([summary('Planned the trip', ['Booked', 'card 4111 1111 1111 1111'])], quiet);
  assert.deepEqual(one[0].crystalMetadata?.key_outcomes, ['Booked']);
  // Neither part holds a value on its own.
  assert.deepEqual(screenAutomatic([summary('My PIN code', ['4821'])], quiet), []);
  assert.deepEqual(screenAutomatic([summary('My card is 4111 1111 1111 1111', ['Booked'])], quiet), []);
  const del = { text: 'My card is 4111 1111 1111 1111', type: 'claim' as const, importance: 8, action: 'DELETE' as const };
  assert.deepEqual(screenAutomatic([del], quiet), [del]);
});

await check('a value at a length limit is checked before the cut', async () => {
  const { screenAutomatic } = await import('./sensitive.js');
  const x = await import('../extraction/extractor.js');
  const at = (max: number) => `${'x'.repeat(max - 15)} 4111 1111 1111 1111`;
  const facts = [
    ...x.parseFactsResponse(JSON.stringify([{ text: at(512), type: 'claim', importance: 8 }])),
    ...x.parseFactsResponse(JSON.stringify([{ text: 'User pays by card', reasoning: at(256), type: 'claim', importance: 8 }])),
    ...x.parseFactsResponse(JSON.stringify([{ text: 'User pays by card', type: 'claim', importance: 8, entities: [{ name: at(128), type: 'concept' }] }])),
  ];
  assert.equal(facts.length, 3);
  assert.deepEqual(screenAutomatic(facts, () => {}), []);
  assert.doesNotMatch(JSON.stringify(screenAutomatic(x.parseDebriefResponse(JSON.stringify([{ text: at(512), type: 'summary', importance: 8 }])) as never, () => {})), /4111/);
  const crystal = x.parseCrystalResponse(JSON.stringify({ narrative: at(512), importance: 8 }), 'chat')!;
  assert.match(crystal.narrative, /4111 1111 1111 1111/);
  const before = sends;
  assert.equal((await save_({ text: 'User pays by card', reasoning: at(256) })).action, 'confirmation_required');
  assert.equal(sends, before);
});

await check('an import checks the full text before it is shortened', async () => {
  const before = sends;
  // The cut at 512 characters would leave 15 of the 16 digits.
  const out = await importTexts([`${'x'.repeat(512 - 19)} 4111 1111 1111 1111 more`]);
  assert.equal(out.imported, 0, JSON.stringify(out).slice(0, 400));
  assert.equal(sends, before);
});

await check('one yes is used by one call, and ends with the account', async () => {
  const { screenedStore } = await import('./sensitive.js');
  const store = new ConfirmationStore(() => Date.now());
  let release = (): void => {};
  const calls: string[] = [];
  const slow = screenedStore(async (input) => {
    calls.push(input.text);
    if (calls.length === 1) return { ok: true, stored: 0, action: 'confirmation_required' };
    await new Promise<void>((resolve) => { release = resolve; });
    return { ok: true, stored: 1 };
  }, () => {}, store);
  const card = { text: 'My card is 4012 8888 8888 1881' };
  const first = await slow(card);
  store.noteUserTurn();
  skew += 6000;
  // Another question followed, so the yes stays.
  await slow({ ...card, allowSensitive: true, confirmToken: String(first.details?.confirm_token) });
  const running = slow({ ...card, allowSensitive: true });
  assert.equal((await slow({ ...card, allowSensitive: true })).action, 'confirmation_required');
  release();
  await running;
  assert.equal(calls.length, 2);
});

await check('an import says how many it left out', async () => {
  const out = await importTexts(['User likes long hikes', 'My card is 4111 1111 1111 1111']);
  assert.equal(out.sensitive_left_out, 1, JSON.stringify(out));
});

await check('the digest is not compiled from a sensitive memory', async () => {
  const { fetchAllActiveClaims } = await import('../digest/digest-sync.js');
  const rows = ['User likes oat milk', 'My card is 4111 1111 1111 1111'].map((t) => ({ isActive: true, encryptedBlob: JSON.stringify({ t, c: 'fact' }) }));
  const claims = await fetchAllActiveClaims('0x1', 'k', Buffer.alloc(32), 10, {
    searchSubgraphBroadened: async () => rows as never,
    decryptFromHex: (hex) => hex,
  }, { info: () => {}, warn: () => {} } as never);
  assert.match(claims, /oat milk/);
  assert.doesNotMatch(claims, /4111/);
});

await check('the terminal remember command refuses a blocked text', async () => {
  const { cmdRemember } = await import('../cli/tr-cli.js');
  const before = sends;
  const exit = process.exit;
  const write = process.stderr.write.bind(process.stderr);
  let said = '';
  process.stderr.write = ((s: string) => { said += s; return true; }) as never;
  process.exit = (() => { throw new Error('exit'); }) as never;
  try {
    await assert.rejects(cmdRemember(['My card is 4111 1111 1111 1111']), /exit/);
  } finally {
    process.exit = exit;
    process.stderr.write = write;
  }
  assert.match(said, /remember refused/);
  assert.doesNotMatch(said, /4111/);
  assert.equal(sends, before);
});

await check('another sender does not give the yes, and an entity role is checked', async () => {
  const before = sends;
  const card = { text: 'My card is 6011 1111 1111 1117' };
  pinConfirmations.noteUserTurn('alice');
  const first = await save_(card);
  pinConfirmations.noteUserTurn('bob');
  skew += 6000;
  const other = await save_({ ...card, allow_sensitive: true, confirm_token: first.confirm_token });
  assert.equal(other.action, 'confirmation_required');
  assert.equal(sends, before);
  const role = await save_({ text: 'User has a bank', entities: [{ name: 'Bank', type: 'concept', role: 'card 4111 1111 1111 1111' }] });
  assert.equal(role.action, 'confirmation_required');
  assert.equal(sends, before);
});

await check('through the guarded memory_save, only the chat that asked gives the yes', async () => {
  const before = sends;
  const card = { text: 'My card is 5555 5555 5555 4444' };
  pinConfirmations.noteUserTurn('web\n', 'agent:main:main');
  const asked = await save_(card);
  const yes = { ...card, allow_sensitive: true, confirm_token: asked.confirm_token };
  pinConfirmations.noteUserTurn('web\n', 'agent:main:other');
  skew += 6000;
  const elsewhere = await save_(yes);
  assert.equal(elsewhere.action, 'confirmation_required');
  assert.equal(sends, before);
  pinConfirmations.noteUserTurn('web\n', 'agent:main:main');
  skew += 6000;
  await save_({ ...yes, confirm_token: elsewhere.confirm_token });
  assert.equal(sends, before + 1);
});

await check('a yes for sensitive data holds through the pinned-memory question', async () => {
  const { screenedStore } = await import('./sensitive.js');
  const { pinReplaceConfirmation } = await import('./pin-confirm.js');
  const store = new ConfirmationStore(() => Date.now());
  const chain = screenedStore(async (input) => {
    const ask = pinReplaceConfirmation('fact-1', input.text, input.confirmToken, store);
    return ask ? { ok: true, stored: 0, action: 'confirmation_required', details: { ...ask } } : { ok: true, stored: 1 };
  }, () => {}, store);
  const card = { text: 'My card is 3530 1113 3330 0000' };
  const sensitive = await chain(card);
  store.noteUserTurn();
  skew += 6000;
  const pinned = await chain({ ...card, allowSensitive: true, confirmToken: String(sensitive.details?.confirm_token) });
  assert.equal(pinned.details?.confirmation_required, 'pinned_replace');
  store.noteUserTurn();
  skew += 6000;
  const done = await chain({ ...card, allowSensitive: true, confirmToken: String(pinned.details?.confirm_token) });
  assert.equal(done.stored, 1, JSON.stringify(done));
});

await check('a compiled digest that the filter does not allow is not stored', async () => {
  const { recompileDigest } = await import('../digest/digest-sync.js');
  const run = async (text: string) => {
    let stored = 0;
    await recompileDigest({
      mode: 'template', previousClaimId: null, nowUnixSeconds: 1_800_000_000,
      logger: { info: () => {}, warn: () => {} } as never,
      deps: {
        fetchAllActiveClaimsFn: async () => JSON.stringify([{ t: text, c: 'pref', cf: 0.9, i: 8, sa: 'test' }]),
        storeDigestClaim: async () => { stored++; },
        tombstoneDigest: async () => {},
        llmFn: null,
      },
    });
    return stored;
  };
  assert.equal(await run('User likes oat milk'), 1);
  assert.equal(await run('My card is 4111 1111 1111 1111'), 0);
});

await check('the extraction prompts hold core\'s rule about secrets', async () => {
  const rule = (s: string) => /NEVER extract secrets[\s\S]*?are NOT secrets\./.exec(s)?.[0];
  const core = readFileSync(new URL('../../../rust/totalreclaw-core/src/prompts/extraction.md', import.meta.url), 'utf8');
  const { EXTRACTION_SYSTEM_PROMPT, COMPACTION_SYSTEM_PROMPT } = await import('../extraction/extractor.js');
  assert.ok(rule(core));
  assert.equal(rule(EXTRACTION_SYSTEM_PROMPT), rule(core));
  assert.equal(rule(COMPACTION_SYSTEM_PROMPT), rule(core));
  const x = await import('../extraction/extractor.js');
  assert.equal(rule(x.CRYSTAL_SYSTEM_PROMPT_CHAT), rule(core));
  assert.equal(rule(x.CRYSTAL_SYSTEM_PROMPT_CODING), rule(core));
});

await check('a value split over two fields is stopped on both ways to store', async () => {
  const { screenAutomatic, screenedStore } = await import('./sensitive.js');
  _setPiiFilterForTests(null);
  const memory = { text: 'My bank PIN code', reasoning: '4821' };
  assert.equal(screenAutomatic([{ ...memory, action: 'ADD' } as never], () => {}).length, 0);
  let stored = 0;
  const save = screenedStore(async () => {
    stored++;
    return { ok: true, stored: 1 } as never;
  });
  assert.equal((await save(memory as never)).action, 'confirmation_required');
  assert.equal(stored, 0);
});

await check('the parts of one memory are read together, by the shared table', async () => {
  const { memoryDecision } = await import('../forget/pii-check.js');
  _setPiiFilterForTests(null);
  const table = JSON.parse(readFileSync(new URL('../../../tests/parity/fixtures/sensitive-join-v1.json', import.meta.url), 'utf8')) as {
    cases: Array<{ name: string; text: string; reasoning?: string; details?: string[]; entries?: string[]; decision: string }>;
  };
  for (const c of table.cases) {
    const others = Object.fromEntries((c.details ?? []).map((d, i) => [`detail ${i + 1}`, d]));
    assert.equal(memoryDecision({ text: c.text, reasoning: c.reasoning, others, entries: c.entries }).decision, c.decision, c.name);
  }
});

process.exit(failed ? 1 : 0);
