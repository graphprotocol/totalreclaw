// scanner-sim: allow — test fixture stubs fetch and reads source files; not shipped (see files allowlist in package.json).
/**
 * No memory text in log lines: a marker word, every level, every output.
 * Run with: npx tsx logs-hold-no-memory-text.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Import state must not land in the real home folder.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-logs-'));

const SECRET = 'zanzibar';
const TEXT = `User will always prefer ${SECRET} for holidays.`;

let out: string[] = [];
const take = (...a: unknown[]) => void out.push(a.map(String).join(' '));
const logger = { debug: take, info: take, warn: take, error: take };
const report = process.stdout.write.bind(process.stdout);
console.log = console.info = console.warn = console.error = console.debug = take;
process.stdout.write = ((c: unknown) => (take(c), true)) as typeof process.stdout.write;
process.stderr.write = ((c: unknown) => (take(c), true)) as typeof process.stderr.write;

let answer = '';
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ choices: [{ message: { content: answer } }] }), { status: 200 })) as typeof fetch;

const { initLLMClient } = await import('./llm/llm-client.js');
const { extractFacts, extractFactsForCompaction } = await import('./extraction/extractor.js');
const { deduplicateBatch } = await import('./extraction/semantic-dedup.js');
const { collectCandidatesForEntities } = await import('./contradiction/contradiction-sync.js');
const { loadLatestDigest } = await import('./digest/digest-sync.js');
const { configureImportRuntime, handlePluginImportFrom } = await import('./import/import-runtime.js');
const { planFactWrite } = await import('./extraction/store-plan.js');
const { runOnboardingWizard } = await import('./pairing/onboarding-cli.js');

initLLMClient({
  primaryModel: 'zai/test-model',
  openclawProviders: { zai: { baseUrl: 'https://llm.invalid/v1', apiKey: 'k' } },
});

let failed = 0;
let n = 0;
async function check(name: string, mustSee: string, run: () => unknown): Promise<void> {
  out = [];
  await run();
  const all = out.join('\n');
  const ok = all.includes(mustSee) && !all.toLowerCase().includes(SECRET);
  if (!ok) failed++;
  report(`${ok ? 'ok' : 'not ok'} ${++n} - ${name}\n`);
}

const MSGS = [
  { role: 'user', content: `Remember, this is important: ${TEXT}` },
  { role: 'assistant', content: 'Noted.' },
];
const runs = [
  ['extractFacts', () => extractFacts(MSGS, 'full', undefined, undefined, logger)],
  ['extractFactsForCompaction', () => extractFactsForCompaction(MSGS, undefined, logger)],
] as const;

for (const [name, run] of runs) {
  await check(`${name}: an answer that is not JSON`, 'not JSON', () => {
    answer = `${TEXT} {broken`;
    // An answer that cannot be read is an error since #929.
    return run().catch(() => {});
  });
  await check(`${name}: topics and an importance bump`, 'lexical bump', () => {
    answer = JSON.stringify({
      topics: [`holidays in ${SECRET}`],
      facts: [{ text: TEXT, type: 'preference', importance: 7, action: 'ADD', source: 'user' }],
    });
    return run();
  });
}

await check('semantic dedup skip', 'Semantic dedup: skipping', () =>
  deduplicateBatch(
    [
      { text: TEXT, type: 'preference', importance: 7 },
      { text: `${TEXT} Again.`, type: 'preference', importance: 7 },
    ],
    new Map([[TEXT, [1, 0]], [`${TEXT} Again.`, [1, 0]]]),
    logger,
  ));

await check('a failed entity query', 'query failed for one entity', () =>
  collectCandidatesForEntities(
    { t: TEXT, c: 'pref', cf: 0.9, i: 7, sa: 'x', e: [{ n: SECRET, tp: 'place' }] } as never,
    'new-id',
    'owner',
    'auth',
    Buffer.alloc(32),
    { searchSubgraph: async () => { throw new Error('relay down'); }, decryptFromHex: () => '' },
    logger,
  ));

await check('a digest that does not parse', 'Digest: decrypt failed', () =>
  loadLatestDigest(
    'owner',
    'auth',
    Buffer.alloc(32),
    {
      searchSubgraph: async () => [{ id: 'fact-id-1', encryptedBlob: 'ab', createdAt: '1' }],
      decryptFromHex: () => { throw new SyntaxError(`Unexpected token in "${TEXT}"`); },
    } as never,
    logger,
  ));

const waitFor = async (mark: string) => {
  for (let i = 0; i < 100 && !out.join('\n').includes(mark); i++) await new Promise((r) => setTimeout(r, 50));
};
let chat = '';

await check('import of a titled conversation', 'extracting facts from chunk', async () => {
  answer = '{}';
  configureImportRuntime({
    storeExtractedFacts: (async () => 0) as never,
    getImportPlan: (async () => ({ managed: false, tier: null })) as never,
  });
  const node = (id: string, role: string, t: string, parent: string | null) => ({
    id, parent, children: [], message: { author: { role }, content: { content_type: 'text', parts: [t] }, create_time: 1 },
  });
  chat = JSON.stringify([
    { title: `Trip to ${SECRET}`, create_time: 1, mapping: { a: node('a', 'user', TEXT, null), b: node('b', 'assistant', 'Noted.', 'a') } },
  ]);
  await handlePluginImportFrom({ source: 'chatgpt', content: chat, disclosure_confirmed: true }, logger);
  await waitFor('extracting facts from chunk');
});

await check('a skip reason written by the triage model', 'triage: skip', async () => {
  answer = JSON.stringify([{ chunk_index: 0, decision: 'SKIP', reason: `about their ${SECRET} project` }]);
  await handlePluginImportFrom({ source: 'chatgpt', content: chat, disclosure_confirmed: true }, logger);
  await waitFor('skipping chunk');
});

await check('an unreadable target id written by the model', 'target could not be read', () =>
  planFactWrite(
    { text: 'x', type: 'claim', importance: 7, action: 'UPDATE', existingFactId: `their ${SECRET} project` } as never,
    null,
    { loadCandidates: async () => [], lookupTargetPin: async () => 'unknown', log: take } as never,
  ));

// Self-hosted: no lookupTargetPin, so the model's id reaches the delete call
// unchecked. The delete runs inside index.ts, so its log lines are source-checked.
await check('self-hosted: the delete lines carry no target id', 'kind=delete', async () => {
  const plan = await planFactWrite(
    { text: 'x', type: 'claim', importance: 7, action: 'DELETE', existingFactId: `their ${SECRET} project` } as never,
    null,
    { loadCandidates: async () => [], log: take } as never,
  );
  take(`kind=${plan.kind}`);
  const src = fs.readFileSync(path.join(import.meta.dirname, 'index.ts'), 'utf-8');
  const at = src.indexOf('await apiClient.deleteFact(id, authKeyHex);');
  const lines = src.slice(at, src.indexOf('\n    }\n  };', at));
  if (at < 0 || /\$\{id\b|delErr\.message/.test(lines)) take(`index.ts logs the target id (${SECRET})`);
});

await check('invalid menu input is not logged', 'Invalid choice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-logs-cli-'));
  const result = await runOnboardingWizard({
    credentialsPath: path.join(dir, 'credentials.json'),
    statePath: path.join(dir, 'state.json'),
    io: { stdout: process.stdout, stderr: process.stderr, ask: async () => SECRET, askHidden: async () => '', close: () => {} },
  });
  logger.warn(`onboarding wizard exited with error: ${result.error}`);
});

await check('no log call prints a slice of a text, a title or an entity name', 'scanned', () => {
  const bad = /(console|logger\??)\.\w+[^;]*\$\{[^}]*(\.text\b|\btext\.slice|\.title\b|\$\{name\}|originalPreview|topics\))/;
  const files = (fs.readdirSync(import.meta.dirname, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/node_modules|dist|e2e/.test(f),
  );
  take(`scanned ${files.length} files`);
  for (const f of files) {
    const hit = bad.exec(fs.readFileSync(path.join(import.meta.dirname, f), 'utf-8'));
    if (hit) take(`${f}: log line with memory text (${SECRET})`);
  }
});

// Log lines that print an error message or a reason. None of them gets memory
// text or model output; a new one has to be looked at before it is added here.
const ALLOWED = new Set([
  "index.ts: *\\n",
  "index.ts: import failed: *\\n",
  "index.ts: import status failed: *\\n",
  // `reason` below is one of the fixed words of forget/protected-target.ts.
  "extraction/store-plan.ts: Auto-resolve: *… not replaced (reason=*)",
  "extraction/store-plan.ts: DELETE dropped, the stored memory stays (reason=*)",
  "extraction/store-plan.ts: UPDATE target not replaced (reason=*), treating as ADD",
  "extraction/store-plan.ts: Store-time gate: *… not replaced (reason=*)",
  "index.ts: import abort failed: *\\n",
  "cli/tr-cli-export-helper.ts: [warn] subgraph request failed: *\\n",
  "cli/tr-cli.ts: tr: *\\n",
  "cli/tr-cli.ts: tr: fatal: *\\n",
  "pairing/onboarding-cli.ts: \\n*\\n",
  "pairing/pair-cli-relay.ts: \\nFailed to open relay pairing session: *\\n",
  "pairing/pair-cli.ts: \\nFailed to create pairing session: *\\n",
  "index.ts: openclaw totalreclaw upgrade failed: *",
  "index.ts: *: refused to tombstone *: *",
  "index.ts: TotalReclaw: import auto-resume failed: *",
  "index.ts: onboarding --json: scope-address derivation failed: *",
  "index.ts: relay pair-cli: scope-address derivation failed (will retry lazily): *",
  "index.ts: pair: scope_address derivation failed (will retry lazily): *",
  "import/import-runtime.ts: Import plan check failed: *",
  "memory/explicit-gate.ts: Replace id refused: *",
  "memory/explicit-gate.ts: Replace existence check failed: *",
  "pairing/onboarding-cli.ts: pair-only delegation crashed: *",
  "pairing/pair-cli-relay.ts: pair-cli (relay): scope_address derivation failed (will retry lazily): *",
  "runtime/format-helpers.ts: TotalReclaw: host autodetect crashed: * — falling back to localhost",
  "setup/skill-register.ts: TotalReclaw: skill auto-register skipped — could not create *: *",
  "setup/skill-register.ts: TotalReclaw: skill auto-register failed for *: *",
  "subgraph/subgraph-search.ts: [TotalReclaw] Subgraph query exception: *",
  "subgraph/trajectory-poller.ts: extractd: state load failed (resetting): *",
  "subgraph/trajectory-poller.ts: extractd: state save failed: *",
  "contradiction/contradiction-sync.ts: Contradiction: subgraph query failed for one entity: *",
  "contradiction/contradiction-sync.ts: Contradiction: candidate retrieval failed: *",
  "contradiction/contradiction-sync.ts: Tuning loop: failed to parse feedback.jsonl: *",
  "contradiction/contradiction-sync.ts: Tuning loop: feedbackToCounterexample failed: *",
  "contradiction/contradiction-sync.ts: Tuning loop: applyFeedback failed: *",
  "digest/digest-sync.ts: Digest: subgraph query failed: *",
  "digest/digest-sync.ts: Digest: fetchAllActiveClaims subgraph query failed: *",
  "digest/digest-sync.ts: Digest: tombstone of previous *\u2026 failed: *",
  "digest/digest-sync.ts: Digest: recompile failed: *",
  "embedding/download-ux.ts: [TotalReclaw] *: attempt * failed (*). Retrying in *s\u2026",
  // The start of the model and its download only; no text is embedded there.
  "embedding/embedding.ts: [TotalReclaw] embedding model not loaded: *",
  "import/import-runtime.ts: Import *: failed: *",
  "import/import-runtime.ts: Import failed: *",
  "index.ts: Failed to fetch fact count (using *): *",
  "index.ts: Smart Account derivation failed: *.",
  "index.ts: Import *: *",
  "index.ts: Import *: auto-resume failed: *",
  "index.ts: Hot-reload from credentials.json failed: *",
  "index.ts: LSH hasher initialization failed (will use word-only indices): *",
  "index.ts: Embedding/LSH generation failed (falling back to word-only indices): *",
  "index.ts: Digest: tuning loop threw: *",
  "index.ts: Digest: background recompile threw: *",
  "index.ts: Quota exceeded \u2014 billing cache invalidated. *",
  "index.ts: Failed to store a fact (*): *",
  "index.ts: native recall: embedding/LSH generation failed (using word-only trapdoors): *",
  "index.ts: TotalReclaw: configureEmbedder failed (will use defaults): *",
  "index.ts: TotalReclaw: embedder prefetch failed (non-fatal \u2014 will retry on first generateEmbedding): *",
  "index.ts: TotalReclaw: could not read OpenClaw profile JSONs (*) \u2014 falling through to env vars",
  "index.ts: message_received tracker write failed: *",
  "index.ts: before_tool_call: state resolution failed: *",
  "index.ts: First-run welcome check failed: *",
  "index.ts: TotalReclaw: native memory capability registration failed \u2014 agent memory_search/memory_get/memory_save UNAVAILABLE until fixed: *",
  "index.ts: TotalReclaw: skill auto-register failed (non-fatal): *",
  "index.ts: TotalReclaw: register() threw: *",
  "pairing/onboarding-cli.ts: onboarding wizard crashed: *",
  "pairing/pair-cli-relay.ts: pair-cli (relay): /v1/register failed (best-effort, will retry on plugin load): *",
  "pairing/pair-cli-relay.ts: pair-cli (relay): completePairing failed: *",
  "pairing/pair-cli.ts: pair-cli crashed: *",
  "pairing/pair-http.ts: pair-http: session * decrypt failed: *",
  "pairing/pair-http.ts: pair-http: completePairing threw: *",
  "pairing/pair-http.ts: pair-http /init: relay session open failed: *",
  "pairing/pair-http.ts: pair-http /init: session * failed: *",
  "subgraph/trajectory-poller.ts: extractd: poll iteration failed: *",
  // #929: `reason` in these is a fixed word (timeout, http_<code>, parse, store, ...).
  "index.ts: agent_end: giving up on * messages (* characters) after * tries, reason=*",
  "subgraph/trajectory-poller.ts: extractd: * -> giving up on * messages (* characters) after * tries, reason=*",
  "extraction/same-fact-judge.ts: Same-fact judge: no answer reason=* id=* ",
  "extraction/same-fact-judge.ts: Same-fact judge: update check not answered reason=* id=*",
]);

for (const [name, run] of runs) {
  await check(`${name}: a failed call logs the status, never the provider answer`, 'http=400 type=invalid_request_error', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(`{"error":{"type":"invalid_request_error","message":"${TEXT}"}}`, { status: 400 })) as typeof fetch;
    try {
      // A failed call is an error since #929.
      await run().catch(() => {});
    } finally {
      globalThis.fetch = realFetch;
    }
  });
}

await check('no log call in extraction/ or llm/ prints an error message', 'scanned', () => {
  const bad =
    /(?:\b(?:console|logger\??|opts\.logger\??)\??\.\w+(?:\?\.)?|\b(?:opts\.|deps\.)?log(?:\?\.)?|\bwarn|\bstderr\.write)\((?:[^()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))*?(?:\.message\b|String\((?:e|err|error|\w+Err)\)|\$\{\s*\w*[Mm](?:sg|essage)\b)/;
  for (const dir of ['extraction', 'llm']) {
    for (const f of fs.readdirSync(path.join(import.meta.dirname, dir))) {
      if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue;
      take(`scanned ${f}`);
      // The one exception: the cut-off error, whose message is fixed text.
      const src = fs.readFileSync(path.join(import.meta.dirname, dir, f), 'utf-8').replace(/instanceof LLMTruncatedError\) \{\s*warn\(err\.message\);/, '');
      if (bad.test(src)) take(`error message logged (${SECRET}): ${f}`);
    }
  }
});

await check('every log line with a message or a reason is on the allow list', 'scanned', () => {
  const risky =
    /(?:\b(?:console|logger\??|api\.logger)\??\.\w+(?:\?\.)?|\b(?:deps\.)?log(?:\?\.)?|\bstderr\.write)\([^;]*?(?:\$\{\s*(?:\w*[Mm]sg|\w*[Mm]essage|\w*[Rr]eason|\w*[Ee]rr(?:or)?\.message)\b|instanceof\s+Error\s*\?\s*\w+\.message)[^;]*;/g;
  const files = (fs.readdirSync(import.meta.dirname, { recursive: true }) as string[]).filter(
    (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/node_modules|dist|e2e/.test(f),
  );
  take(`scanned ${files.length} files`);
  for (const f of files) {
    for (const m of fs.readFileSync(path.join(import.meta.dirname, f), 'utf-8').matchAll(risky)) {
      const line = `${f}: ${m[0].match(/[`'](.*?)[`']/s)?.[1].replace(/\$\{[^}]*\}/g, '*')}`;
      if (!ALLOWED.has(line)) take(`not on the allow list (${SECRET}): ${line}`);
    }
  }
});

report(`# ${n - failed}/${n} passed\n`);
process.exit(failed ? 1 : 0);
