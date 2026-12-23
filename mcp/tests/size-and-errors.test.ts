/**
 * Size limits and error answers of debrief, remember, the rewrites and the
 * self-hosted import. index.ts starts a server when it loads, so the handlers
 * are run from its source without the last call (`main()`).
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { MAX_FACT_BYTES, submitRewrite } from '../src/forget/write-path';
import { rememberInputError } from '../src/remember-gate';
import { handleImport } from '../src/tools/import';

const prepared: string[] = [];
const embedded: string[] = [];
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async (text: string) => {
    embedded.push(text);
    throw new Error('no embedding');
  },
}));
let prepare: 'fails' | 'ready' = 'fails';
jest.mock('../src/forget/write-path', () => ({
  ...jest.requireActual('../src/forget/write-path'),
  prepareSummary: async (_deps: unknown, blob: string) => {
    prepared.push(blob);
    if (prepare === 'fails') throw new Error(`cannot prepare ${blob}`);
    const id = `00000000-0000-4000-8000-00000000000${prepared.length}`;
    const payload = {
      id, timestamp: new Date().toISOString(), owner: '0x0', encryptedBlob: 'aa', blindIndices: [],
      decayScore: 1, source: 'mcp_debrief', contentFp: 'f', agentId: 'mcp-server',
    };
    return { payload, text: 'User moved to Porto', embedding: [1], blob };
  },
}));
// The service answers that the operation did not go through, unless a test says more.
const REFUSED = async () => ({ success: false, txHash: '0x1234567890ab', batchSize: 1 });
let mockSend: () => Promise<unknown> = REFUSED;
jest.mock('../src/subgraph/dataedge-refresh', () => ({
  ...jest.requireActual('../src/subgraph/dataedge-refresh'),
  submitWithDataEdgeRefresh: async (o: { submit: (c: object) => Promise<unknown> }) => o.submit({}),
}));
jest.mock('../src/subgraph/store', () => ({
  ...jest.requireActual('../src/subgraph/store'),
  submitFactBatchOnChain: (_payloads: unknown, config: { beforeSend?: () => void }) => {
    // As the real one does: after this the operation may be on its way.
    config.beforeSend?.();
    return mockSend();
  },
}));

type Handler = (state: never, args: unknown) => Promise<{ content: Array<{ text: string }> }>;

function handlers(): { handleRememberSubgraph: Handler; handleDebriefSubgraph: Handler } {
  const dir = path.join(__dirname, '..', 'src');
  const src = fs.readFileSync(path.join(dir, 'index.ts'), 'utf-8');
  const end = src.lastIndexOf('\nmain()');
  expect(end).toBeGreaterThan(0);
  const js = ts.transpileModule(
    `${src.slice(src.startsWith('#!') ? src.indexOf('\n') : 0, end)}\nexport { handleRememberSubgraph, handleDebriefSubgraph };\n`,
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
  ).outputText;
  const mod = { exports: {} as never };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const load = (id: string) => require(id.startsWith('.') ? path.join(dir, id.replace(/\.js$/, '')) : id);
  new Function('require', 'module', 'exports', '__dirname', '__filename', js)(
    load, mod, mod.exports, dir, path.join(dir, 'index.js'),
  );
  return mod.exports;
}

let h: ReturnType<typeof handlers>;

const state = { smartAccountAddress: '0x0000000000000000000000000000000000000001' };

async function call(fn: Handler, args: unknown): Promise<Record<string, unknown>> {
  return JSON.parse((await fn(state as never, args)).content[0].text) as Record<string, unknown>;
}

beforeAll(() => { h = handlers(); });
beforeEach(() => {
  prepared.length = 0;
  prepare = 'fails';
  mockSend = REFUSED;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

test('debrief: every list entry and the session id of a summary have a length limit', async () => {
  const long = 'x'.repeat(5000);
  const emojiAtTheCut = 'x'.repeat(511) + '\u{1F41D}';
  await call(h.handleDebriefSubgraph, {
    crystal: { narrative: 'Planned the trip to Porto', key_outcomes: [long], files_affected: [long], lessons: [emojiAtTheCut], session_id: long },
  });
  const blob = JSON.parse(prepared[0]);
  const metadata = blob.metadata ?? blob;
  // A cut through an emoji leaves no half character.
  expect(prepared[0]).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
  expect(metadata.key_outcomes[0]).toHaveLength(512);
  expect(metadata.files_affected[0]).toHaveLength(512);
  expect(metadata.session_id).toHaveLength(256);
});

test('debrief: an item that cannot be prepared is in the answer, without its text', async () => {
  const out = await call(h.handleDebriefSubgraph, { facts: [{ text: 'User moved to Porto' }] });
  expect(out).toMatchObject({ success: false, stored: 0, results: [{ success: false, index: 0 }] });
  expect(out.error).toContain('not stored');
  expect(JSON.stringify(out)).not.toContain('Porto');
});

test.each([
  ['crystal', { crystal: { narrative: 'Planned the trip to Porto' } }],
  ['facts', { facts: [{ text: 'User moved to Porto' }] }],
])('debrief (%s): a write that did not go through has an error', async (_form, args) => {
  prepare = 'ready';
  const out = await call(h.handleDebriefSubgraph, args);
  expect(out).toMatchObject({ success: false, stored: 0 });
  expect(out.error).toContain('not accepted');
});

test.each([
  ['crystal', { crystal: { narrative: 'Planned the trip to Porto' } }],
  ['facts', { facts: [{ text: 'User moved to Porto' }] }],
])('debrief (%s): a write with no clear answer is unconfirmed, not a failure to send again', async (_form, args) => {
  prepare = 'ready';
  mockSend = async () => { throw new Error('no receipt'); };
  const out = await call(h.handleDebriefSubgraph, args);
  expect(out).toMatchObject({ success: false, stored: 0 });
  const entry = (out.results as Array<Record<string, unknown>> | undefined)?.[0] ?? out;
  expect(entry).toMatchObject({ status: 'unconfirmed' });
  expect(out.error).toContain('May be stored; check with totalreclaw_recall');
});

test('remember: `fact` with `facts`, and a `replaces` that is not text, are refused', async () => {
  for (const args of [
    { fact: 'User likes tea', facts: [{ text: 'User likes coffee' }] },
    { fact: 'User likes tea', replaces: 7 },
    { facts: [{ text: 'User likes tea', replaces: ['x'] }] },
  ]) {
    const out = await call(h.handleRememberSubgraph, args);
    expect(out).toMatchObject({ success: false });
    expect(out.error).toContain('Nothing was stored');
    expect(rememberInputError(args)).toBe(out.error);
  }
  expect(rememberInputError({ fact: 'x', replaces: null })).toBeNull();
  expect(rememberInputError({ fact: '', facts: [{ text: 'x', replaces: 'id' }, null] })).toBeNull();
});

test('remember: half a character is cleaned before anything reads the text', async () => {
  await call(h.handleRememberSubgraph, { fact: 'User likes tea \ud83d' }).catch(() => undefined);
  expect(embedded[0]).toBe('User likes tea \ufffd');
});

test('a rewrite over the size limit is refused before it is sent', async () => {
  const submit = jest.fn();
  await expect(submitRewrite({ payloadBytes: MAX_FACT_BYTES + 1, submit, rewrite: {} } as never))
    .rejects.toThrow('too long to change');
  expect(submit).not.toHaveBeenCalled();
});

test('pin, unpin, retype and set_scope give the size of what they send to the check', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  expect(src).toContain('payloadBytes: payloads.reduce((n, p) => n + p.length, 0),');
});

async function importContent(content: string, remember: () => Promise<string>) {
  const client = { recall: async () => [], remember, forget: async () => undefined };
  const out = await handleImport({ client } as never, { content, format: 'json' });
  return JSON.parse(out.content[0].text);
}

test('import: not a success when every store failed', async () => {
  const fails = async () => { throw new Error('Storage full'); };
  expect(await importContent('{"facts":[{"text":"a fact"}]}', fails)).toMatchObject({ success: false, facts_imported: 0 });
  expect(await importContent('{"facts":[]}', fails)).toMatchObject({ success: true });
});

test('import: a JSON error does not quote the content', async () => {
  const out = await importContent('MARKER is not json', async () => 'id');
  expect(out.success).toBe(false);
  expect(out.errors[0].error).toContain('JSON parse error');
  expect(JSON.stringify(out)).not.toContain('MARKER');
});

test('import: valid JSON with one bad item is not called invalid JSON', async () => {
  const out = await importContent('{"facts":[{"text":"a fact"},null]}', async () => 'id');
  expect(out).toMatchObject({ facts_imported: 1 });
  expect(out.errors[0].error).toContain('Fact 1: missing or invalid text field');
});

test('debrief: a value at the length limit is checked before the cut', async () => {
  // The cut at 512 characters would leave 14 of the 16 digits, which no longer read as a card.
  const long = `${'x'.repeat(512 - 15)} 4111 1111 1111 1111`;
  prepare = 'ready';
  const out = await call(h.handleDebriefSubgraph, {
    crystal: { narrative: 'User moved to Porto this week', key_outcomes: [long], session_id: 's' },
  });
  expect(out).toMatchObject({ removed_sensitive: 1 });
  expect(prepared[prepared.length - 1]).not.toContain('4111');

  const narrative = await call(h.handleDebriefSubgraph, { crystal: { narrative: long } });
  expect(narrative).toMatchObject({ stored: false, blocked: 'sensitive' });
});
