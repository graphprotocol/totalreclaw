/** No memory text in log lines: a marker word, every level, every output. */

import fs from 'node:fs';
import path from 'node:path';

jest.mock('@totalreclaw/client', () => ({ TotalReclaw: jest.fn() }));
jest.mock('../src/extraction/llm-client.js', () => ({
  ...jest.requireActual('../src/extraction/llm-client.js'),
  chatCompletion: jest.fn(),
  resolveLLMConfig: jest.fn(() => ({ apiKey: 'k', baseUrl: 'https://llm.invalid/v1', model: 'm', apiFormat: 'openai' })),
}));

import { chatCompletion } from '../src/extraction/llm-client.js';
import { extractFacts, extractFactsForCompaction } from '../src/extraction/extractor.js';
import { collectCandidatesForEntities } from '../src/contradiction-sync';
import { gateExplicitItem, type ExplicitItemDeps } from '../src/subgraph/explicit-remember';
import { handleRemember } from '../src/tools/remember';

const SECRET = 'zanzibar';
const TEXT = `User will always prefer ${SECRET} for holidays.`;
const MSGS = [
  { role: 'user', content: `Remember, this is important: ${TEXT}` },
  { role: 'assistant', content: 'Noted.' },
];
const llm = chatCompletion as jest.Mock;

let out: string[];
const take = (...a: unknown[]) => void out.push(a.map(String).join(' '));
const logger = { debug: take, info: take, warn: take, error: take };

beforeEach(() => {
  out = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, m).mockImplementation(take);
  }
  for (const s of [process.stdout, process.stderr]) {
    jest.spyOn(s, 'write').mockImplementation(((c: unknown) => (take(c), true)) as never);
  }
});
afterEach(() => jest.restoreAllMocks());

function expectClean(mustSee: string): void {
  const all = out.join('\n');
  expect(all).toContain(mustSee);
  expect(all.toLowerCase()).not.toContain(SECRET);
}

describe.each([
  ['extractFacts', () => extractFacts(MSGS, 'full', undefined, undefined, logger)],
  ['extractFactsForCompaction', () => extractFactsForCompaction(MSGS, undefined, logger)],
])('%s', (_name, run) => {
  test('an answer that is not JSON', async () => {
    llm.mockResolvedValue(`${TEXT} {broken`);
    // extractFacts rejects such an answer (#1061); the error must not hold the text either.
    await run().catch((error) => expect(String(error).toLowerCase()).not.toContain(SECRET));
    expectClean('not JSON');
  });

  test('topics and an importance bump', async () => {
    llm.mockResolvedValue(
      JSON.stringify({
        topics: [`holidays in ${SECRET}`],
        facts: [{ text: TEXT, type: 'preference', importance: 7, action: 'ADD', source: 'user' }],
      }),
    );
    await run();
    expectClean('lexical bump');
  });
});

test('a failed entity query does not name the entity', async () => {
  await collectCandidatesForEntities(
    { t: TEXT, c: 'pref', cf: 0.9, i: 7, sa: 'x', e: [{ n: SECRET, tp: 'place' }] } as never,
    'new-id',
    'owner',
    'auth',
    Buffer.alloc(32),
    { searchSubgraph: async () => { throw new Error('relay down'); }, decryptFromHex: () => '' },
    logger,
  );
  expectClean('query failed for one entity');
});

test('a remember stopped by the gate (managed)', async () => {
  const deps: ExplicitItemDeps = {
    loadCandidates: async () => [{ id: 'old-1', text: TEXT, embedding: [1, 0], pinned: false }],
    lookupFact: async () => null,
    decryptBlob: () => '',
    log: take,
  } as unknown as ExplicitItemDeps;
  await gateExplicitItem(deps, { text: TEXT, embedding: [1, 0], force: false }, undefined, 0.85);
  expectClean('Store-time gate');
});

test('a remember stopped by the gate (self-hosted)', async () => {
  const client = {
    recall: async () => [{ fact: { id: 'old-1', text: TEXT, metadata: {} }, score: 1, vectorScore: 0.99 }],
    remember: async () => 'new-id',
    isReady: () => true,
  };
  await handleRemember({ client } as never, { fact: TEXT });
  expectClean('Store-time gate');
});

test('no log call prints a slice of a text, a title or an entity name', () => {
  const src = path.join(__dirname, '..', 'src');
  const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  const bad = /(console|logger\??)\.\w+[^;]*\$\{[^}]*(\.text\b|\btext\.slice|\.title\b|\$\{name\}|originalPreview|topics\))/;
  const hits = files.filter((f) => bad.test(fs.readFileSync(path.join(src, f), 'utf-8')));
  expect(hits).toEqual([]);
});

test.each([
  ['extractFacts', () => extractFacts(MSGS, 'full', undefined, undefined, logger)],
  ['extractFactsForCompaction', () => extractFactsForCompaction(MSGS, undefined, logger)],
])('%s: a failed call logs the status, never the provider answer', async (_name, run) => {
  llm.mockImplementation(jest.requireActual('../src/extraction/llm-client.js').chatCompletion);
  const realFetch = global.fetch;
  global.fetch = (async () =>
    new Response(`{"error":{"type":"invalid_request_error","message":"${TEXT}"}}`, { status: 400 })) as typeof fetch;
  try {
    // extractFacts rejects a failed call (#1061); the error must not hold the answer either.
    await run().catch((error) => expect(String(error).toLowerCase()).not.toContain(SECRET));
  } finally {
    global.fetch = realFetch;
  }
  expectClean('http=400 type=invalid_request_error');
});

test('a failure without a status keeps its system code and kind', () => {
  const { llmErrorLabel } = jest.requireActual('../src/extraction/llm-error-label.js');
  const low = new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) });
  expect(llmErrorLabel(new Error('LLM call failed: fetch failed', { cause: low }))).toBe('Error code=ENOTFOUND network');
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  expect(llmErrorLabel(new Error('LLM call failed: x', { cause: timeout }))).toBe('Error timeout');
  expect(llmErrorLabel(new Error('x', { cause: new SyntaxError(SECRET) }))).toBe('Error bad response');
  expect(llmErrorLabel(Object.assign(new Error('x'), { name: `a\n${SECRET}`, code: SECRET }))).toBe('Error');
});

test('no log call in the extraction folder prints an error message', () => {
  const src = path.join(__dirname, '..', 'src', 'extraction');
  // A log call, its arguments (nested brackets included), then a message.
  // The one exception: the cut-off error, whose message is fixed text.
  const bad =
    /(?:\b(?:console|logger\??|opts\.logger\??)\??\.\w+(?:\?\.)?|\b(?:opts\.)?log(?:\?\.)?|\bwarn|\bstderr\.write)\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*?(?:\.message\b|String\((?:e|err|error|\w+Err)\)|\$\{\s*\w*[Mm](?:sg|essage)\b)/;
  const hits = fs.readdirSync(src).filter((f) => bad.test(fs.readFileSync(path.join(src, f), 'utf-8').replace(/instanceof LLMTruncatedError\) \{\s*warn\(err\.message\);/, '')));
  expect(hits).toEqual([]);
});
