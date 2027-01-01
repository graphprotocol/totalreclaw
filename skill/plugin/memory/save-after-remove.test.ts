// scanner-sim: allow (test only; not in the npm package)
/**
 * A memory that the user saves again after it was removed is stored, also while
 * the index still lists the removed row. The real tools and hooks against a fake
 * relay whose index is late. Uses the public BIP-39 test phrase.
 *
 * Run with: npx tsx memory/save-after-remove.test.ts
 * The cases run in two parts, so that neither nears the runner's time limit;
 * save-after-remove-2.test.ts runs the second one.
 */
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'tr-again-'));
mkdirSync(path.join(home, '.totalreclaw'));
// An install that has run before, so that what was said here is read.
writeFileSync(path.join(home, '.totalreclaw', 'groups-marks.json'), JSON.stringify({ marks: {}, before: 0, gateSince: 1 }));
Object.assign(process.env, {
  HOME: home,
  TOTALRECLAW_CREDENTIALS_PATH: path.join(home, 'credentials.json'),
  TOTALRECLAW_RECOVERY_PHRASE: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
  TOTALRECLAW_SERVER_URL: 'http://relay.test',
  TOTALRECLAW_RPC_URL: 'http://rpc.test',
  TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
  TOTALRECLAW_EXTRACT_INTERVAL: '1',
});

// A stand-in embedder bundle: equal texts are equal vectors, others are unrelated.
const bundle = path.join(home, '.totalreclaw', 'embedder', 'v1');
const files = {
  'node_modules/@huggingface/transformers/package.json': JSON.stringify({
    name: '@huggingface/transformers', type: 'module', exports: { '.': './index.mjs' },
  }),
  'node_modules/@huggingface/transformers/index.mjs': `
export class AutoTokenizer { static async from_pretrained() { return async (text) => ({ text }); } }
export class AutoModel { static async from_pretrained() {
  return async ({ text }) => {
    const data = new Float32Array(640);
    let n = 2166136261;
    for (const c of text) n = Math.imul(n ^ c.codePointAt(0), 16777619) >>> 0;
    data[n % 640] = 1;
    return { sentence_embedding: { data } };
  };
} }
export async function pipeline() {}
`,
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
for (const [name, text] of Object.entries(files)) {
  mkdirSync(path.dirname(path.join(bundle, name)), { recursive: true });
  writeFileSync(path.join(bundle, name), text);
}
writeFileSync(path.join(bundle, 'manifest.json'), JSON.stringify({
  version: 'v1', model_id: 'harrier-oss-270m-q4', dimension: 640, tarball_sha256: sha(''), tarball_size_bytes: 0,
  files: Object.entries(files).map(([p, t]) => ({ path: p, sha256: sha(t), size: Buffer.byteLength(t) })),
}));

/** The next send is answered with 429, after this runs. */
let busyOnce: (() => void) | undefined;

/** The index. It never changes by itself: the plugin's writes are not in it. */
let rows: Array<{ id: string; encryptedBlob: string; encryptedEmbedding?: string }> = [];
let extracted: unknown[] = [];
let sends = 0;
/** Another computer removed what is asked about. */
let removedElsewhere = false;
let refuseWrites = false;
/** The search answers 502; every other read works. */
let searchDown = false;
/** The send gets no answer, and nothing lands. */
let lost = false;
/** The calldata of every send that went through. */
const sent: string[] = [];
/** The relay refuses every write with this. */
let gate: { status: number; error_code: string; method?: string } | null = null;
let tier = 'free';
/** How many prompts the model had when the first write was refused. */
let promptsAtRefusal: number | undefined;
/** What the model was asked. */
const prompts: string[] = [];
/** The search tags of every search. */
const asked: string[] = [];
/** The tag list of each index query. */
const tagLists: string[][] = [];
/** The ids whose payload was loaded. */
const loaded: string[] = [];

globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  // A relay without sign-in.
  if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const rpc = (result: unknown) => json({ jsonrpc: '2.0', id: 1, result });
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  if (url.host === 'llm.test') {
    prompts.push(String(init?.body));
    return json({ choices: [{ message: { content: JSON.stringify({ topics: [], facts: extracted }) } }] });
  }
  if (url.host === 'rpc.test') {
    return rpc(body.method === 'eth_getCode' ? '0x60' : `0x${'0'.repeat(24)}${'a'.repeat(40)}`);
  }
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  if (url.pathname === '/v1/register') return json({ success: true, user_id: 'u1' });
  if (url.pathname.startsWith('/v1/billing')) return json({ tier, free_writes_used: 0, free_writes_limit: 250, chain_id: 100, data_edge_address: `0x${'c'.repeat(40)}` });
  if (url.pathname === '/v1/bundler') {
    if (gate && (!gate.method || gate.method === body.method)) {
      promptsAtRefusal ??= prompts.length;
      return new Response(JSON.stringify({ error_code: gate.error_code }), { status: gate.status });
    }
    if (body.method === 'pimlico_getUserOperationGasPrice') return rpc({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (body.method === 'eth_call') return rpc('0x0');
    if (body.method === 'pm_sponsorUserOperation') {
      if (refuseWrites) return json({ jsonrpc: '2.0', id: 1, error: { code: -32500, message: 'refused' } });
      return rpc({
        callGasLimit: '0x1', verificationGasLimit: '0x1', preVerificationGas: '0x1',
        paymaster: `0x${'b'.repeat(40)}`, paymasterData: '0x',
        paymasterVerificationGasLimit: '0x1', paymasterPostOpGasLimit: '0x1',
      });
    }
    if (body.method === 'eth_sendUserOperation' && busyOnce) {
      const during = busyOnce;
      busyOnce = undefined;
      during();
      return new Response('slow down', { status: 429 });
    }
    if (body.method === 'eth_sendUserOperation' && lost) return new Response('bad gateway', { status: 502 });
    if (body.method === 'eth_sendUserOperation') { sends++; sent.push(body.params[0].callData); return rpc(`0x${'1'.repeat(64)}`); }
    return rpc({ success: true, receipt: { transactionHash: `0x${'2'.repeat(64)}`, status: '0x1' } });
  }
  asked.push(...(body.variables?.trapdoors ?? []));
  if (body.variables?.trapdoors) tagLists.push(body.variables.trapdoors);
  const query = String(body.query ?? '');
  const live = rows.map((r) => ({ ...r, owner: body.variables?.owner, encryptedEmbedding: r.encryptedEmbedding ?? null, decayScore: '1', timestamp: '1780000000', createdAt: '1780000000', isActive: true, indexScheme: 1 }));
  if (searchDown && query.includes('blindIndexes')) return new Response('bad gateway', { status: 502 });
  if (query.includes('blindIndexes')) {
    return json({ data: { blindIndexes: live.map((r) => ({ id: r.id, fact: { id: r.id } })) } });
  }
  const ids: string[] | undefined = body.variables?.ids;
  if (ids && query.includes('encryptedBlob')) loaded.push(...ids);
  // The confirm after a pin: the new row is there at once.
  if (query.includes('blockNumber') && ids && !query.includes('KnownRows')) {
    return json({ data: { facts: [{ id: ids[0], owner: body.variables?.owner, isActive: true, blockNumber: '1' }] } });
  }
  if (query.includes('KnownRows')) {
    return json({ data: { facts: removedElsewhere ? ids!.map((id) => ({ id, isActive: false })) : [] } });
  }
  const after: string = body.variables?.lastId ?? '';
  return json({ data: { facts: ids ? live.filter((r) => ids.includes(r.id)) : live.filter((r) => r.id > after), globalStates: [] } });
}) as typeof fetch;

const { deriveKeys } = await import('../crypto/crypto.js');
const { encryptToHex, decryptFromHex } = await import('../runtime/format-helpers.js');
const { readClaimFromBlob } = await import('../extraction/claims-helper.js');
const { accountAddress, forgottenListFor } = await import('./forget-write-guard.js');
const { default: plugin } = await import('../index.js');

interface Tool { name: string; execute: (id: string, params: unknown) => Promise<unknown> }
const tools: Tool[] = [];
const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
const noop = () => {};
const logs: string[] = [];
const log = (m: string) => { logs.push(m); };
const session = { sessionKey: 'agent:main:main' };
const cli: Array<(ctx: { program: unknown }) => void> = [];
/** Runs an `openclaw totalreclaw ...` command as the host does, with a stand-in for commander. */
const command = async (path_: string, ...args: unknown[]): Promise<void> => {
  const actions = new Map<string, (...a: unknown[]) => Promise<void>>();
  const node = (names: string[]): unknown => new Proxy({}, {
    get: (_t, key: string) => {
      if (key === 'command') return (name: string) => node([...names, name.split(' ')[0]]);
      if (key === 'commands') return names.length === 0 ? [node(['totalreclaw'])] : [];
      if (key === 'name') return () => names[names.length - 1];
      if (key === 'action') return (fn: (...a: unknown[]) => Promise<void>) => { actions.set(names.join(' '), fn); return node(names); };
      return () => node(names);
    },
  });
  for (const register of cli) await register({ program: node([]) });
  assert.ok(actions.has(path_), `no such command: ${[...actions.keys()].join(', ')}`);
  await actions.get(path_)!(...args);
};
plugin.register(new Proxy(
  {
    logger: { info: log, warn: log, error: log, debug: noop },
    config: {
      agents: { defaults: { model: { primary: 'zai/glm-5.1' } } },
      models: { providers: { zai: { apiKey: 'test-key', baseUrl: 'http://llm.test', models: [{ id: 'glm-5.1' }] } } },
    },
    pluginConfig: {},
    // The command line session: a direct chat of the owner.
    runtime: { agent: { session: { getSessionEntry: () => undefined } } },
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => hooks.set(name, fn),
    registerCli: (fn: (ctx: { program: unknown }) => void) => { cli.push(fn); },
    registerTool: (t: Tool | ((ctx: unknown) => Tool)) => tools.push(typeof t === 'function' ? t(session) : t),
  } as Record<string, unknown>,
  { get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined) },
) as never);
const call = async (name: string, params: unknown): Promise<Record<string, unknown>> => {
  const out = await tools.find((t) => t.name === name)!.execute('c1', params) as { content: Array<{ text: string }> };
  return { text: out.content[0].text };
};

const phrase = process.env.TOTALRECLAW_RECOVERY_PHRASE!;
const { encryptionKey } = deriveKeys(phrase);
const row = (n: number, text: string) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  encryptedBlob: encryptToHex(JSON.stringify({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, text, type: 'preference', source: 'user',
    schema_version: '1.0', created_at: '2026-01-01T00:00:00Z',
  }), encryptionKey),
});
/** The protobuf records in some calldata: the id and the encrypted blob of each. */
function records(callData: string): Array<{ id: string; blob: Buffer }> {
  const data = Buffer.from(callData.slice(2), 'hex');
  const out: Array<{ id: string; blob: Buffer }> = [];
  for (let at = data.indexOf('\n$'); at >= 0; at = data.indexOf('\n$', at + 1)) {
    const id = data.subarray(at + 2, at + 38).toString();
    if (!/^[0-9a-f-]{36}$/.test(id)) continue;
    let i = at + 38;
    const varint = () => { let n = 0; let by = 1; let b: number; do { b = data[i++]; n += (b & 127) * by; by *= 128; } while (b & 128); return n; };
    let blob = Buffer.alloc(0);
    for (let tag = varint(); tag >> 3 > 1 && tag >> 3 <= 4; tag = varint()) {
      if ((tag & 7) === 0) { varint(); continue; }
      const length = varint();
      if (tag >> 3 === 4) blob = data.subarray(i, i + length);
      i += length;
    }
    out.push({ id, blob });
  }
  return out;
}
/** What the chain holds after the sends since `from`: the rows of the index, then every write. */
function live(from: number): string[] {
  const vault = new Map<string, string>();
  const put = (id: string, hex: string) => {
    try {
      const doc = readClaimFromBlob(decryptFromHex(hex, encryptionKey));
      vault.set(id, doc.text);
    } catch {
      vault.delete(id); // a removal
    }
  };
  for (const r of rows) put(r.id, r.encryptedBlob);
  for (const callData of sent.slice(from)) for (const r of records(callData)) put(r.id, r.blob.toString('hex'));
  return [...vault.values()].sort();
}

const list = () => forgottenListFor(home, accountAddress(phrase), encryptionKey);

/** Save; when asked for a yes, the user answers in a later message and it is saved again. */
const saveWithYes = async (text: string): Promise<string> => {
  const first = (await call('memory_save', { text })).text as string;
  const token = /"confirm_token":\s*"([0-9a-f]+)"/.exec(first)?.[1] ?? /confirm_token[^0-9a-f]+([0-9a-f]{16})/.exec(first)?.[1];
  assert.ok(token, `asked first: ${first.slice(0, 200)}`);
  await hooks.get('message_received')!({ content: 'yes, keep it' }, session);
  ahead += 60_000; // a person needs a moment to answer
  return (await call('memory_save', { text, confirm_token: token })).text as string;
};

let failed = 0;
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const PART = process.env.SAVE_AFTER_REMOVE_PART ?? '1';
const SECOND_PART_FROM = 'pin, unpin, retype and set scope keep every tag and the fingerprint, from the tools and tr';
let part = '1';
const check = async (name: string, fn: () => Promise<void>) => {
  if (name === SECOND_PART_FROM) part = '2';
  // The last case reads what its own part wrote: it runs in both.
  if (part !== PART && name !== 'the wire holds keyed tags only') return;
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${String(err).slice(0, 300)} | ${logs.slice(-8).join(' | ').slice(0, 900)}`);
  }
};

await check('forgotten, then "yes, keep it": stored again while the index still lists the old row', async () => {
  const oat = row(1, 'User drinks oat milk in the morning');
  rows = [oat];
  const gone = (await call('memory_forget', { memory_id: oat.id })).text as string;
  assert.equal(list().size, 1, gone);
  const before = sends;
  const out = await saveWithYes('User drinks oat milk in the morning');
  assert.equal(sends, before + 1, out);
  assert.equal(list().size, 0, 'the entry is taken off the list');
});

await check('another client stored it again: the yes takes it off the forgotten list', async () => {
  const old = row(2, 'User collects old maps');
  rows = [old];
  await call('memory_forget', { memory_id: old.id });
  assert.ok(list().size > 0);
  rows = [row(3, 'User collects old maps')];
  const out = await saveWithYes('User collects old maps');
  assert.equal(list().size, 0, out);
});

await check('corrected with replaces and back again: the first text is stored', async () => {
  const rex = row(4, "User's dog is called Rex");
  rows = [rex];
  const from = sent.length;
  const first = (await call('memory_save', { text: "User's dog is called Max", replaces: rex.id })).text as string;
  const max = /"(?:fact_id|memory_id)":\s*"([0-9a-f-]{36})"/.exec(first)?.[1];
  assert.deepEqual(live(from), ["User's dog is called Max"], first);
  // Back again, naming the row that the index does not show yet.
  const newId = max ?? records(sent.at(-1)!).find((r) => r.id !== rex.id)!.id;
  const out = (await call('memory_save', { text: "User's dog is called Rex", replaces: newId })).text as string;
  assert.deepEqual(live(from), ["User's dog is called Rex"], out);
});

await check('replaced, then extracted again by automatic extraction: stored', async () => {
  const tea = row(5, 'User prefers green tea after lunch');
  rows = [tea];
  await call('memory_save', { text: 'User prefers black coffee after lunch', replaces: tea.id });
  const before = sends;
  extracted = [{ text: 'User prefers green tea after lunch', type: 'preference', importance: 8, action: 'ADD', confidence: 0.9 }];
  await hooks.get('message_received')!({ content: 'x' }, session);
  await hooks.get('agent_end')!({
    success: true,
    messages: [
      { role: 'user', content: 'I am back to green tea after lunch, I prefer it' },
      { role: 'assistant', content: 'Noted.' },
    ],
  }, session);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sends, before + 1);
});

const pin = async (id: string) => {
  const out = (await call('memory_pin', { memory_id: id })).text as string;
  assert.match(out, /"ok":\s*true/, out);
};

await check('pinned, then the same text saved or captured while the index is late: no second copy', async () => {
  const seat = row(6, 'User prefers aisle seats on planes');
  rows = [seat];
  await pin(seat.id);
  const before = sends;
  const from = sent.length - 1; // the pin
  const out = (await call('memory_save', { text: 'User prefers aisle seats on planes' })).text as string;
  extracted = [{ text: 'User prefers aisle seats on planes', type: 'preference', importance: 8, action: 'ADD', confidence: 0.9 }];
  await hooks.get('message_received')!({ content: 'x' }, session);
  await hooks.get('agent_end')!({
    success: true,
    messages: [
      { role: 'user', content: 'I prefer aisle seats on planes, pin that please' },
      { role: 'assistant', content: 'Done.' },
    ],
  }, session);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(sends, before, out);
  assert.deepEqual(live(from), ['User prefers aisle seats on planes']);
});

await check('pinned, then removed by another computer: saving it again stores it', async () => {
  const tent = row(7, 'User sleeps in a blue tent');
  rows = [tent];
  await pin(tent.id);
  rows = [];
  removedElsewhere = true;
  const before = sends;
  const out = (await call('memory_save', { text: 'User sleeps in a blue tent' })).text as string;
  removedElsewhere = false;
  assert.equal(sends, before + 1, out);
});

await check('a refused forget leaves the memory: saving it again stores no copy', async () => {
  const kite = row(8, 'User flies a red kite');
  rows = [kite];
  refuseWrites = true;
  const gone = (await call('memory_forget', { memory_id: kite.id })).text as string;
  refuseWrites = false;
  const before = sends;
  const out = (await call('memory_save', { text: 'User flies a red kite' })).text as string;
  assert.equal(sends, before, `${gone} | ${out}`);
});

await check('forgotten by another program here, then the yes: stored', async () => {
  const fig = row(9, 'User grows figs on the balcony');
  rows = [fig];
  list().add({ id: fig.id, text: 'User grows figs on the balcony' });
  const before = sends;
  const out = await saveWithYes('User grows figs on the balcony');
  assert.equal(sends, before + 1, out);
});

await check('control: an untouched memory is still "already stored"', async () => {
  const row10 = row(10, 'User reads on the night train');
  rows = [row10];
  const before = sends;
  const out = (await call('memory_save', { text: 'User reads on the night train' })).text as string;
  assert.match(out, /already_stored/);
  assert.equal(sends, before);
});

await check('a refused correction, then the first text again: one row', async () => {
  const cat = row(11, "User's cat is called Tom");
  rows = [cat];
  const from = sent.length;
  refuseWrites = true;
  await call('memory_save', { text: "User's cat is called Sam", replaces: cat.id });
  refuseWrites = false;
  const out = (await call('memory_save', { text: "User's cat is called Tom" })).text as string;
  assert.deepEqual(live(from), ["User's cat is called Tom"], out);
});

await check('a pin with no answer, and nothing landed: search still finds the memory', async () => {
  const bees = row(12, 'User keeps bees');
  rows = [bees];
  lost = true;
  await pin(bees.id).catch(() => {});
  lost = false;
  const out = (await call('memory_search', { query: 'User keeps bees' })).text as string;
  assert.match(out, /User keeps bees/);
});

await check('a search and the automatic recall send words and similarity tags in one sorted list', async () => {
  rows = [row(13, 'User keeps bees')];
  const query = 'where does the user keep the bees';
  for (const search of [
    () => call('memory_search', { query }),
    async () => hooks.get('before_prompt_build')!({ prompt: query, messages: [] }, { sessionKey: 'agent:main:main', sessionId: 's1', runId: 's1' }),
  ]) {
    tagLists.length = 0;
    await search();
    const tags = tagLists.find((list) => list.length > 1)!; // not the digest's own query
    const words = (await import('../crypto/vault-crypto.js')).stemTags(query, encryptionKey);
    assert.ok(words.every((t) => tags.includes(t)), 'the word tags, as they are written');
    assert.equal(tags.length, words.length + 20, 'and one similarity tag for each table');
    assert.deepEqual(tags, [...tags].sort());
  }
});

await check('one batch loads each row once', async () => {
  rows = [row(21, 'User sails on lakes'), row(22, 'User paints fences')];
  extracted = ['User bakes rye bread', 'User fixes bicycles', 'User studies Portuguese'].map((text) => ({ text, type: 'claim', source: 'user', importance: 8, action: 'ADD' }));
  const before = loaded.length;
  await hooks.get('before_reset')!({ messages: [
    { role: 'user', content: 'I bake rye bread, fix bicycles and study Portuguese' },
    { role: 'assistant', content: 'Noted.' },
  ] }, session);
  const ids = loaded.slice(before);
  // Once for the extraction's context, once for all three duplicate checks.
  assert.deepEqual(ids.sort(), rows.flatMap((r) => [r.id, r.id]).sort());
});

await check('a copy of a forgotten memory in the index is no stored memory', async () => {
  const first = row(14, 'User drinks rice milk');
  rows = [first, row(15, 'User drinks rice milk')];
  // Another program forgot the first: only its id is on the list, no note here.
  list().add({ id: first.id, text: 'User drinks rice milk' });
  const before = sends;
  await saveWithYes('User drinks rice milk');
  assert.equal(sends, before + 1);
});

/** The conversation so far: extraction reads only what is new in it. */
const history: Array<{ role: string; content: string }> = [];
/** The user says the fact, and automatic extraction runs. */
const capture = async (text: string, entities?: unknown[]) => {
  extracted = [{ text, type: 'preference', source: 'user', importance: 8, action: 'ADD', confidence: 0.9, entities }];
  await hooks.get('message_received')!({ content: text }, session);
  history.push({ role: 'user', content: text }, { role: 'assistant', content: 'Noted.' });
  await hooks.get('agent_end')!({ success: true, messages: history }, session);
  await new Promise((r) => setTimeout(r, 600));
};

// The index does not list the first write yet, and the search fails: the second is still compared with it.
await check('saved twice while only the search fails: one copy', async () => {
  rows = [];
  const from = sent.length;
  await call('memory_save', { text: 'User keeps the spare key under the flower pot' });
  searchDown = true;
  const out = (await call('memory_save', { text: 'User keeps the spare key under the flower pot' })).text as string;
  searchDown = false;
  assert.deepEqual(live(from), ['User keeps the spare key under the flower pot'], out);
});

await check('extracted twice while only the search fails: one copy', async () => {
  rows = [];
  const from = sent.length;
  await capture('User prefers window seats on night trains');
  const stored = sends;
  assert.ok(sent.length > from, 'the first one is stored');
  searchDown = true;
  logs.length = 0;
  await capture('User prefers window seats on night trains');
  assert.ok(logs.some((l) => /extractFacts returned 1 raw facts/.test(l)), 'the second one was extracted');
  assert.equal(sends, stored);
  searchDown = false;
  assert.deepEqual(live(from), ['User prefers window seats on night trains']);
});

await check('stored while the search fails: the replacement and the log say it was not checked', async () => {
  const old = row(30, 'User rides a red bike');
  rows = [old];
  searchDown = true;
  const out = (await call('memory_save', { text: 'User rides a green bike', replaces: old.id })).text as string;
  assert.match(out, /"action":\s*"replaced"/, out);
  assert.match(out, /"duplicate_check":\s*"not_done"/, out);
  logs.length = 0;
  await capture('User owns a canvas tent');
  searchDown = false;
  assert.ok(logs.some((l) => /Auto-extraction results: .*not checked for duplicates=1/.test(l)), logs.join(' | '));
});

// internal#573: the only memory data this plugin keeps on disk between versions is
// the sealed list of forgotten facts (texts, no tags or fingerprints). This one
// was written by 3.5 with core 2.9.0, for the public test phrase.
const LIST_OF_3_5 =
  'iVRSTAEG+kotzMAZXdiNUz77G3dTPDb1EnFQwXMlvUkNNWLABpzlmWNuZ56ao8zjjoHOXmjKH6X35sSWISD8BhZEf9BAu4+U4eqWzAI/z6w4ZZlLirZK4V5LwGcew5+2hTWHOf5UF8vMF/OakYZ2rHo5Qy3vhNehYkhpwOuA/Qw+ZRu6n7NslrvhdGN4Eauif0EuzTz4N/LTWDcv/TfEXeOXyRr66Fx46g==';
const BEES = 'User keeps bees behind the garage';

await check('a forgotten list saved by 3.5 is read, and what is sent after a yes is built anew', async () => {
  const account = accountAddress(phrase).toLowerCase();
  writeFileSync(path.join(home, `forget-ledger-${account}.sealed`), Buffer.from(LIST_OF_3_5, 'base64'));
  assert.deepEqual(list().entries().map((e) => e.text), [BEES]);
  rows = [];
  const from = sent.length;
  const out = await saveWithYes(BEES);
  assert.equal(sent.length, from + 1, out);
  const { stemTags } = await import('../crypto/vault-crypto.js');
  const wire = Buffer.from(sent.at(-1)!.slice(2), 'hex').toString('latin1');
  assert.ok(stemTags(BEES, encryptionKey).every((tag) => wire.includes(tag)), 'keyed tags');
});

await check('a write the relay cannot take is tried once, and an explicit save says so', async () => {
  rows = [];
  gate = { status: 400, error_code: 'payload_too_large' };
  const out = (await call('memory_save', { text: 'User collects ferry tickets from Lisbon' })).text as string;
  assert.match(out, /too large to send/, out);
  // A write that lands in between: the next refusal is one bad memory again.
  gate = null;
  await call('memory_save', { text: 'User collects matchboxes from Faro' });
  gate = { status: 400, error_code: 'payload_too_large' };
  logs.length = 0;
  await capture('User paints lighthouses in watercolour');
  assert.ok(logs.some((l) => /a write was refused; \d+ messages are not read again/.test(l)), logs.join(' | '));
  assert.ok(!logs.some((l) => /refused.*lighthouses/.test(l)));
  gate = null;
  prompts.length = 0;
  await capture('User bakes rye bread on Sundays');
  assert.ok(prompts.length > 0 && !prompts.some((p) => p.includes('lighthouses in watercolour')), 'not read again');
});

await check('writes refused as too old: no turn is given up', async () => {
  rows = [];
  gate = { status: 426, error_code: 'client_unsupported' };
  logs.length = 0;
  await capture('User keeps a map of every tram in Porto');
  // A day later each time: past the hour and past every wait after a failure.
  for (let n = 0; n < 16; n++) {
    ahead += 24 * 60 * 60_000;
    await capture(`User waters the lemon tree, week ${n}`);
  }
  gate = null;
  ahead += 61 * 60_000;
  prompts.length = 0;
  await capture('User fixes an old radio');
  assert.ok(prompts.some((p) => p.includes('every tram in Porto')), 'the first waiting turn is still read');
  assert.ok(!logs.some((l) => /giving up on/.test(l)), logs.filter((l) => /giving up/.test(l)).join(' | '));
});

await check('only writes refused: reads work, and no model is asked again for an hour', async () => {
  rows = [row(77, 'User drinks oat milk in the morning')];
  ahead += 2 * 60 * 60_000;
  gate = { status: 426, error_code: 'client_unsupported' };
  await capture('User collects stamps from Malta');
  const found = (await call('memory_search', { query: 'User drinks oat milk in the morning' })).text as string;
  assert.ok(found.includes('oat milk') && !found.includes('too old'), found);
  prompts.length = 0;
  await capture('User plants basil on the balcony');
  assert.equal(prompts.length, 0, 'the passing read did not end the refusal of writes');
  const told = JSON.stringify(await hooks.get('before_prompt_build')!({ prompt: 'User drinks oat milk in the morning', messages: [] }, { sessionKey: 'agent:main:main', sessionId: 'w1', runId: 'w1' }));
  assert.ok(told.includes('cannot save new memories') && !told.includes('not available') && told.includes('oat milk'), told);
  gate = null;
});

await check('a session summary that cannot be saved is said in the log', async () => {
  ahead += 2 * 60 * 60_000;
  gate = { status: 426, error_code: 'client_unsupported', method: 'pm_sponsorUserOperation' };
  logs.length = 0;
  prompts.length = 0;
  promptsAtRefusal = undefined;
  extracted = [{ text: 'User is learning to sail a dinghy', type: 'claim', source: 'user', importance: 8, action: 'ADD' }];
  await hooks.get('before_reset')!({ messages: [
    { role: 'user', content: 'I am learning to sail a dinghy this summer' },
    { role: 'assistant', content: 'Nice.' },
  ] }, session);
  assert.ok(logs.some((l) => /no session summary is saved/.test(l)), logs.join(' | '));
  assert.equal(prompts.length, promptsAtRefusal, 'no model call after the refusal');
  gate = null;
});

await check('an import asks the write path first and stops at the first refusal', async () => {
  ahead += 2 * 60 * 60_000;
  tier = 'pro';
  const { handlePluginImportFrom } = await import('../import/import-runtime.js');
  const file = path.join(home, 'conversations.json');
  writeFileSync(file, JSON.stringify([1, 2, 3].map((n) => ({
    title: `t${n}`, create_time: 1780000000 + n, mapping: {
      a: { id: 'a', parent: null, children: [], message: { author: { role: 'user' }, create_time: 1780000000 + n, content: { content_type: 'text', parts: [`I moved to Braga in year ${n} and I like it there`] } } },
    },
  }))));
  const run = () => handlePluginImportFrom({ source: 'chatgpt', file_path: file }, { info: log, warn: log, error: log, debug: noop } as never, async () => 'yes');
  gate = { status: 426, error_code: 'client_unsupported' };
  prompts.length = 0;
  const blocked = await run();
  assert.match(String(blocked.error), /too old/, JSON.stringify(blocked));
  assert.equal(prompts.length, 0, 'nothing went to the model');

  // The service does not look at the client's version on a price request.
  ahead += 2 * 60 * 60_000;
  gate = { status: 426, error_code: 'client_unsupported', method: 'eth_estimateUserOperationGas' };
  const asked = await run();
  assert.match(String(asked.error), /too old/, JSON.stringify(asked));
  assert.equal(prompts.length, 0, 'found out before the model was asked');

  ahead += 2 * 60 * 60_000;
  gate = { status: 426, error_code: 'client_unsupported', method: 'pm_sponsorUserOperation' };
  promptsAtRefusal = undefined;
  const stopped = await run();
  assert.match(String(stopped.error), /too old/, JSON.stringify(stopped));
  assert.equal(prompts.length, promptsAtRefusal, 'no model call after the refusal');
  gate = null;
  tier = 'free';
  ahead += 2 * 60 * 60_000;
});

await check('a similarity tag function that fails stops the write, nothing is sent', async () => {
  rows = [row(78, 'User rides a blue bicycle to work')];
  ahead += 2 * 60 * 60_000;
  const { LSHHasher } = await import('../embedding/lsh.js');
  const real = LSHHasher.prototype.hash;
  LSHHasher.prototype.hash = () => { throw new TypeError('hashKeyed is not a function'); };
  const from = sent.length;
  try {
    const saved = (await call('memory_save', { text: 'User keeps bees on the roof of the shed' })).text as string;
    assert.doesNotMatch(saved, /^Saved|stored the memory/i, saved);
    const pinned = (await call('memory_pin', { fact_id: rows[0]!.id })).text as string;
    assert.match(pinned, /nothing was changed/i, pinned);
  } finally {
    LSHHasher.prototype.hash = real;
  }
  assert.equal(sent.length, from);
});

// A rewritten row must be found, and counted as the same sentence, like a new one.
const { generateContentFingerprintV2, stemTags: words } = await import('../crypto/vault-crypto.js');
const { dedupKey } = deriveKeys(phrase);
const lastWrite = () => {
  const wire = Buffer.from(sent.at(-1)!.slice(2), 'hex').toString('latin1');
  return {
    tags: new Set([...wire.matchAll(/\*@([0-9a-f]{64})/g)].map((m) => m[1]!)),
    fingerprints: [...wire.matchAll(/R@([0-9a-f]{64})/g)].map((m) => m[1]!),
  };
};
/** The index now lists what the last send wrote. */
const listLastWrite = () => {
  rows = records(sent.at(-1)!).filter((r) => r.blob.length > 1).map((r) => ({ id: r.id, encryptedBlob: r.blob.toString('hex') }));
  return rows[0]!.id;
};

await check('pin, unpin, retype and set scope keep every tag and the fingerprint, from the tools and tr', async () => {
  rows = [];
  ahead += 2 * 60 * 60_000;
  const text = 'User keeps a sailing boat in Aveiro';
  await call('memory_save', { text });
  const fresh = lastWrite();
  const similarity = fresh.tags.size - words(text, encryptionKey).length;
  assert.ok(similarity >= 20, `similarity tags on a new row: ${similarity}`);
  assert.deepEqual(fresh.fingerprints, [generateContentFingerprintV2(text, dedupKey)]);
  const same = (what: string) => {
    const now = lastWrite();
    assert.deepEqual([...fresh.tags].filter((t) => !now.tags.has(t)), [], `${what}: tags lost`);
    assert.deepEqual(now.fingerprints, fresh.fingerprints, `${what}: fingerprint`);
  };
  const tools_: Array<[string, Record<string, unknown>]> = [
    ['memory_pin', {}], ['memory_unpin', {}], ['memory_retype', { new_type: 'preference' }], ['memory_set_scope', { scope: 'work' }],
  ];
  for (const [name, params] of tools_) {
    const id = listLastWrite();
    const from = sent.length;
    const out = (await call(name, { fact_id: id, ...params })).text as string;
    assert.equal(sent.length, from + 1, `${name}: ${out}`);
    same(name);
  }
  writeFileSync(path.join(home, 'credentials.json'), JSON.stringify({ mnemonic: phrase, userId: 'u1' }));
  const { main } = await import('../cli/tr-cli.js');
  for (const argv of [['pin'], ['unpin'], ['retype', 'claim'], ['set_scope', 'personal']]) {
    const id = listLastWrite();
    const from = sent.length;
    const saved = { argv: process.argv, out: process.stdout.write };
    process.argv = ['node', 'tr-cli.js', argv[0]!, id, ...argv.slice(1)];
    try {
      await main();
    } finally {
      process.argv = saved.argv;
    }
    assert.equal(sent.length, from + 1, `tr ${argv[0]}`);
    same(`tr ${argv[0]}`);
  }
});

await check('a relay that refuses every write: turns stay unread and an import can be resumed', async () => {
  rows = [];
  ahead += 2 * 60 * 60_000;
  await call('memory_save', { text: 'User waters orchids on Fridays' }); // a write that lands
  gate = { status: 400, error_code: 'payload_undecodable' };
  logs.length = 0;
  await capture('User collects old keys');
  await capture('User repairs a canoe'); // the second refusal in a row
  prompts.length = 0;
  await capture('User grows chillies');
  assert.equal(prompts.length, 0, 'down: no model call');
  const answer = (await call('memory_save', { text: 'User feeds pigeons at noon' })).text as string;
  assert.match(answer, /did not take/, answer);
  const other = (await call('memory_save', { text: 'User keeps two geese', replaces: 'no-such-id' })).text as string;
  assert.doesNotMatch(other, /did not take/, other);
  // Hour after hour of the same: nothing is given up.
  logs.length = 0;
  for (let n = 0; n < 12; n++) {
    ahead += 61 * 60_000;
    await capture(`User repaints the gate, week ${n}`);
  }
  assert.ok(!logs.some((l) => /giving up on|not read again/.test(l)), logs.filter((l) => /giving up|not read/.test(l)).join(' | '));
  gate = null;
  ahead += 61 * 60_000;
  prompts.length = 0;
  await capture('User learns the accordion');
  assert.ok(prompts.some((p) => p.includes('repairs a canoe')), 'what was said while down is read');

  tier = 'pro';
  const { handlePluginImportFrom } = await import('../import/import-runtime.js');
  const file = path.join(home, 'all-refused.json');
  writeFileSync(file, JSON.stringify([{
    title: 'u1', create_time: 1780000101, mapping: {
      a: { id: 'a', parent: null, children: [], message: { author: { role: 'user' }, create_time: 1780000101, content: { content_type: 'text', parts: ['Last year I started to paint boats in Olhao every weekend'] } } },
    },
  }]));
  const run = (more: object = {}) => handlePluginImportFrom({ source: 'chatgpt', file_path: file, ...more }, { info: log, warn: log, error: log, debug: noop } as never, async () => 'yes');
  ahead += 2 * 60 * 60_000;
  await call('memory_save', { text: 'User counts swallows at dusk' }); // ends the row of refusals
  extracted = [{ text: 'User paints boats in Olhao', type: 'claim', source: 'user', importance: 8, action: 'ADD' }];
  gate = { status: 400, error_code: 'payload_undecodable', method: 'pm_sponsorUserOperation' };
  const refused = await run();
  assert.equal(refused.status, 'failed', JSON.stringify(refused));
  assert.match(String(refused.error), /nothing could be stored/);
  // Down after one more refusal: no model is asked about an import.
  await call('memory_save', { text: 'User sketches lighthouses at night' });
  prompts.length = 0;
  const blocked = await run({ resume_id: refused.import_id });
  assert.match(String(blocked.error), /did not take/, JSON.stringify(blocked));
  assert.equal(prompts.length, 0, 'nothing went to the model');
  gate = null;
  ahead += 2 * 60 * 60_000;
  const resumed = await run({ resume_id: refused.import_id });
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
  tier = 'free';
  ahead += 2 * 60 * 60_000;
});

await check('our own export file is imported: written, readable, and nothing twice', async () => {
  rows = [];
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'tr-own-')), 'own.json');
  writeFileSync(file, JSON.stringify({
    format: 'totalreclaw-export', version: 1, facts: [
      { id: 'a', text: 'User rows on the Douro on Sundays', type: 'preference', importance: 7, pinned: true },
      { id: 'b', text: 'User drinks oat milk in the morning', type: 'preference' },
    ],
  }));
  rows = [row(1, 'User drinks oat milk in the morning')];
  const from = sent.length;
  let out = '';
  const write = process.stdout.write.bind(process.stdout);
  const run = async (opts: object): Promise<Record<string, unknown>> => {
    out = '';
    process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
    const exit = process.exit;
    process.exit = (() => { throw new Error(`the command ended the process: ${out}`); }) as typeof process.exit;
    try {
      await command('totalreclaw import from', 'totalreclaw', { file, json: true, ...opts });
    } finally {
      process.stdout.write = write;
      process.exit = exit;
    }
    return (opts as { json?: boolean }).json === undefined && 'json' in opts
      ? {} : JSON.parse(out.trim().split('\n').pop()!) as Record<string, unknown>;
  };
  const preview = await run({});
  assert.deepEqual([preview.preview, preview.to_import, preview.already_in_your_account], [true, 1, 1], out);
  assert.equal(sent.length, from, 'nothing sent before a yes');
  // No flag gives the yes, and the agent's shell gets nothing at all.
  assert.equal((await run({ yes: true, json: undefined }).catch(() => ({})), sent.length), from, out);
  assert.match(out, /their own terminal/);
  process.env.OPENCLAW_SHELL = 'exec';
  let told = '';
  const warn = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => { told += chunk; return true; }) as typeof process.stderr.write;
  try {
    await run({ yes: true }).catch(() => ({}));
  } finally {
    process.stderr.write = warn;
    delete process.env.OPENCLAW_SHELL;
  }
  assert.match(told, /Run this command yourself in a terminal/);
  assert.equal(out, '', 'not even the preview');
  assert.equal(sent.length, from);
  process.exitCode = 0;
  // A person at a terminal answers the question.
  const terminal = Object.assign(new PassThrough(), { isTTY: true });
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const errTTY = process.stderr.isTTY;
  const atTerminal = async (): Promise<void> => {
    Object.defineProperty(process, 'stdin', { configurable: true, get: () => terminal });
    process.stderr.isTTY = true;
    terminal.write('y\n');
    try {
      await run({ json: undefined }).catch(() => ({}));
    } finally {
      Object.defineProperty(process, 'stdin', stdin);
      process.stderr.isTTY = errTTY;
    }
  };
  await atTerminal();
  assert.match(out, /1 memories imported\./);
  assert.equal(sent.length, from + 1, 'one operation');
  assert.ok(live(from).includes('User rows on the Douro on Sundays'), live(from).join(' | '));
  // The relay says wait, and the memory is forgotten meanwhile: the same bytes are not sent again.
  writeFileSync(file, JSON.stringify({
    format: 'totalreclaw-export', version: 1,
    facts: [{ id: 'c', text: 'User collects old maps of Porto', type: 'preference' },
      { id: 'd', text: 'User swims before breakfast in June', type: 'preference' }],
  }));
  // The wait after the last send has its own tests; here it would only slow the run.
  const lastSends = readdirSync(home).filter((name) => name.startsWith('import-last-send-'));
  assert.equal(lastSends.length, 1);
  rmSync(path.join(home, lastSends[0]!));
  const before = sent.length;
  let repeats = 0;
  busyOnce = () => {
    repeats++;
    list().add({ id: row(9, 'User collects old maps of Porto').id, text: 'User collects old maps of Porto' });
  };
  await atTerminal();
  assert.equal(repeats, 1, out);
  const stored = live(before).join(' | ');
  assert.ok(stored.includes('User swims before breakfast'), `${stored} ${out}`);
  assert.ok(!stored.includes('old maps of Porto'), stored);
  assert.match(out, /1 you forgot/);
  assert.equal(process.exitCode ?? 0, 0);
});

await check('a repeat after "slow down" checks the forgotten list again', async () => {
  rows = [];
  ahead += 2 * 60 * 60_000;
  const forget = (n: number, text: string) => (): void => { list().add({ id: row(n, text).id, text }); };
  // An explicit save: forgotten while the relay says wait, so nothing is sent.
  let from = sent.length;
  busyOnce = forget(41, 'User collects glass marbles from Sintra');
  await call('memory_save', { text: 'User collects glass marbles from Sintra' });
  assert.equal(busyOnce, undefined, 'the relay was asked');
  assert.equal(sent.length, from, live(from).join(' | '));
  // Automatic extraction: the forgotten one stays out, the other one is sent.
  from = sent.length;
  extracted = ['User whittles spoons out of cherry wood', 'User plays the concertina on Mondays']
    .map((text) => ({ text, type: 'preference', source: 'user', importance: 8, action: 'ADD', confidence: 0.9 }));
  busyOnce = forget(42, 'User whittles spoons out of cherry wood');
  history.push({ role: 'user', content: 'two things' }, { role: 'assistant', content: 'Noted.' });
  await hooks.get('message_received')!({ content: 'two things' }, session);
  await hooks.get('agent_end')!({ success: true, messages: history }, session);
  await new Promise((r) => setTimeout(r, 8000));
  const stored = live(from).join(' | ');
  assert.ok(stored.includes('concertina'), stored);
  assert.ok(!stored.includes('cherry wood'), stored);
  assert.equal(sent.length - from, 1, 'stored once is sent once');
  // tr remember, a program of its own.
  from = sent.length;
  busyOnce = forget(43, 'User repairs old barometers');
  const { main } = await import('../cli/tr-cli.js');
  const { argv, exit } = process;
  process.argv = ['node', 'tr-cli.js', 'remember', 'User repairs old barometers'];
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  try {
    await assert.rejects(main(), /exit 1/);
  } finally {
    Object.assign(process, { argv, exit });
  }
  assert.equal(busyOnce, undefined, 'the relay was asked');
  assert.equal(sent.length, from, live(from).join(' | '));
});

// internal#573: nothing this run wrote or searched for is an unkeyed hash.
await check('the wire holds keyed tags only', async () => {
  const { stemTags, entityTag } = await import('../crypto/vault-crypto.js');
  rows = [];
  await capture('User deploys the billing service at Initech', [{ name: 'Initech', type: 'company' }]);
  // A search of this case's own: each part checks what it asked for itself.
  await call('memory_search', { query: 'oat milk' });
  const wrote = sent.map((c) => Buffer.from(c.slice(2), 'hex').toString('latin1')).join('');
  const texts = [wrote, asked.join(' ')];
  // What the unkeyed tags were: SHA-256 of a word, of "stem:" + word, of a name, of the marker.
  const words = ['User deploys the billing service at Initech', 'User drinks oat milk in the morning',
    'User prefers aisle seats on planes', BEES].join(' ').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 1);
  const legacy = [...words.flatMap((w) => [sha(w), sha(`stem:${w}`)]), sha('entity:initech'), sha('type:digest')];
  assert.ok(legacy.length > 10);
  for (const hash of legacy) assert.ok(!texts.some((t) => t.includes(hash)), `an unkeyed hash went out: ${hash}`);
  for (const tag of [...stemTags('billing', encryptionKey), entityTag('Initech', encryptionKey)]) {
    assert.ok(wrote.includes(tag), 'the keyed tags of the new fact are written');
  }
  assert.ok(stemTags('oat milk', encryptionKey).every((t) => asked.includes(t)), 'searches ask for the keyed tags');
});

// A first case of the second part that was renamed would leave that part empty.
assert.equal(part, '2');
process.exit(failed ? 1 : 0);
