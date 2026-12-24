/**
 * The managed `totalreclaw_remember` and `totalreclaw_debrief` handlers
 * themselves: a sensitive reason or summary stops before anything is embedded
 * or prepared. index.ts starts a server when it loads, so the test runs its
 * source without the last call (`main()`).
 */

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import * as pii from '../src/pii';

const prepared: string[] = [];
jest.mock('../src/subgraph/embedding', () => ({
  ...jest.requireActual('../src/subgraph/embedding'),
  generateEmbedding: async () => { throw new Error('EMBEDDING REACHED'); },
}));
jest.mock('../src/forget/write-path', () => ({
  ...jest.requireActual('../src/forget/write-path'),
  prepareSummary: async (_deps: unknown, blob: string) => {
    prepared.push(blob);
    throw new Error('PREPARE REACHED');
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

const CARD = '4111 1111 1111 1111';
const REASON = { fact: 'User pays by card', reasoning: `the card is ${CARD}` };
let h: ReturnType<typeof handlers>;
let log: jest.SpyInstance;

async function call(fn: Handler, args: unknown): Promise<Record<string, unknown>> {
  return JSON.parse((await fn({} as never, args)).content[0].text) as Record<string, unknown>;
}

beforeAll(() => { h = handlers(); });
beforeEach(() => {
  prepared.length = 0;
  log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  expect(JSON.stringify(log.mock.calls)).not.toContain(CARD);
  jest.restoreAllMocks();
});

test.each([
  ['reason', REASON],
  ['reason in metadata', { fact: REASON.fact, metadata: { reasoning: REASON.reasoning } }],
])('remember: a sensitive %s asks', async (_name, args) => {
  const out = await call(h.handleRememberSubgraph, args);
  expect(out).toMatchObject({ stored: false, blocked: 'sensitive', category: 'payment_card' });
  expect(String(out.next_step)).toContain('Sensitive part: reasoning.');
});

test('remember: a fact of a batch asks', async () => {
  const out = await call(h.handleRememberSubgraph, { facts: [{ text: REASON.fact, reasoning: REASON.reasoning }] });
  expect(out.results).toMatchObject([{ success: false, blocked: 'sensitive', category: 'payment_card' }]);
});

test('debrief: a sensitive narrative asks, then passes after the confirmation', async () => {
  const args = { crystal: { narrative: `Paid the trip with ${CARD}` } };
  const first = await call(h.handleDebriefSubgraph, args);
  expect(first).toMatchObject({ success: false, stored: false, blocked: 'sensitive', category: 'payment_card' });
  expect(prepared).toEqual([]);
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + pii.CONFIRM_TOKEN_MIN_AGE_MS + 1000);
  await call(h.handleDebriefSubgraph, { ...args, allow_sensitive: true, confirm_token: first.confirm_token });
  expect(prepared).toHaveLength(1);
});

test('debrief: a sensitive list entry never reaches the prepared memory', async () => {
  await call(h.handleDebriefSubgraph, {
    crystal: { narrative: 'Planned the Porto trip', key_outcomes: ['booked', `card ${CARD}`], files_affected: ['a.ts', 'ab'.repeat(32)] },
  });
  expect(JSON.parse(prepared[0]).metadata).toMatchObject({ key_outcomes: ['booked'], files_affected: ['a.ts'] });
});

test('debrief: a sensitive item of facts[] is reported, the others go on', async () => {
  const out = await call(h.handleDebriefSubgraph, { facts: [{ text: `card is ${CARD}` }, { text: 'User moved to Porto' }] });
  // The preparation of the other one fails here, so it is reported too.
  expect(out.results).toMatchObject([
    { success: false, index: 0, blocked: 'sensitive' },
    { success: false, index: 1, error: expect.stringContaining('not stored') },
  ]);
  expect(prepared.map((b) => JSON.parse(b).text)).toEqual(['User moved to Porto']);
});

test('debrief: a value split over the narrative and a list entry asks, nothing is prepared', async () => {
  const out = await call(h.handleDebriefSubgraph, {
    crystal: { narrative: 'User reset the door PIN code', key_outcomes: ['4821'] },
  });
  expect(out).toMatchObject({ success: false, blocked: 'sensitive', category: 'password' });
  expect(prepared).toEqual([]);
});

test('debrief: a filter that fails on a list entry answers with an error, nothing is prepared', async () => {
  pii._setPiiFilterForTests((text) => {
    if (text.includes('boom')) throw new Error('no filter');
    return JSON.stringify({ decision: 'allow' });
  });
  const out = await call(h.handleDebriefSubgraph, {
    crystal: { narrative: 'Planned the trip to Porto', key_outcomes: ['boom'] },
  });
  pii._setPiiFilterForTests(null);
  expect(out).toMatchObject({ success: false });
  expect(String(out.error)).toContain('not stored');
  expect(prepared).toEqual([]);
});
