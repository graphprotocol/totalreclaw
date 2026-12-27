#!/usr/bin/env node
/**
 * Staging E2E for complete forget in the MCP server (#934), the five steps of
 * `docs/specs/totalreclaw/complete-forget.md` section 7.
 *
 * Drives the built server over stdio against the STAGING relay with a fresh
 * account whose phrase is made in memory and never printed or written. The exact
 * copy, the Crystal and a digest row are written with the library store function
 * (the write gate stops copies). Every check of the vault decrypts ALL active
 * rows and counts the unreadable ones.
 *
 * Every request to the relay carries `X-TotalReclaw-Test: true`; any other
 * totalreclaw.xyz host is refused (`staging-only-fetch.cjs`). Nothing is
 * written unless billing says chain 100 and the staging V2 DataEdge.
 *
 *   cd mcp && npm run build && node tests/e2e/complete-forget-staging-e2e.mjs
 *
 * Exit codes: 0 every check passed, 1 a check failed, 2 refused to write.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { generateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = path.resolve(HERE, '..', '..');
const PRELOAD = path.join(HERE, 'staging-only-fetch.cjs');
const STAGING_URL = 'https://api-staging.totalreclaw.xyz';
const STAGING_V2_DATA_EDGE = '0xd3dce61edbcfc76c781a617bed722bbdc23a57c6';

const require = createRequire(import.meta.url);
require(PRELOAD);
process.env.TOTALRECLAW_SERVER_URL = STAGING_URL;
delete process.env.TOTALRECLAW_DATA_EDGE_ADDRESS;
delete process.env.TOTALRECLAW_SUBGRAPH_URL;
delete process.env.TOTALRECLAW_RECOVERY_PHRASE;

const dist = (p) => require(path.join(MCP_ROOT, 'dist', p));
const { deriveKeys, deriveLshSeed, computeAuthKeyHash, encrypt, decrypt } =
  dist('subgraph/crypto.js');
const { LSHHasher } = dist('subgraph/lsh.js');
const { generateEmbedding, getEmbeddingDims } = dist('subgraph/embedding.js');
const { deriveSmartAccountAddress } = dist('smart-account-address.js');
const { readActiveRowsPage } = dist('subgraph/search.js');
const { toPayloadId } = dist('subgraph/fact-ids.js');
const { buildV1ClaimBlob } = dist('claims-helper.js');
const { encodeRecordKeyed } = dist('subgraph/protobuf.js');
const { KeyedTagger } = dist('subgraph/keyed-tags.js');
const { submitFactBatchOnChain } = dist('subgraph/store.js');
const { encodeEmbeddingPayload } = dist('embedding-codec.js');

const SCUBA = 'User wants to get a scuba diving certification';
const BIRDS = 'User enjoys birdwatching';
const MIXED = 'User enjoys birdwatching, sailing and pottery';
const WITHOUT_BIRDS = 'User enjoys sailing and pottery';
const UNRELATED = 'User drinks oat milk in the morning';
const DIET = 'User has no dietary restrictions';
const SCUBA_NOTE =
  'User explicitly requested that memories about wanting a scuba diving certification be permanently deleted and never stored again.';
const DIET_NOTE =
  "Previous 'no dietary restrictions' fact was deleted at user request; do not assume anything about their diet.";

let failed = 0;
let passed = 0;
const check = (step, name, ok, detail) => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} [${step}] ${name}${ok || detail === undefined ? '' : ` -- ${JSON.stringify(detail).slice(0, 600)}`}`);
  return ok;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn().catch(() => false);
    if (v || Date.now() > end) return v;
    await sleep(5_000);
  }
}

const phrase = generateMnemonic(wordlist, 128);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-forget-e2e-'));
let stderr = '';

async function startServer() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--require', PRELOAD, path.join(MCP_ROOT, 'dist', 'index.js')],
    env: {
      HOME: tmp,
      TMPDIR: tmp,
      TOTALRECLAW_SERVER_URL: STAGING_URL,
      TOTALRECLAW_STATE_DIR: path.join(tmp, 'state'),
      TOTALRECLAW_CREDENTIALS_PATH: path.join(tmp, 'credentials.json'),
      TOTALRECLAW_CACHE_PATH: path.join(tmp, 'cache'),
      TOTALRECLAW_RECOVERY_PHRASE: phrase,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'totalreclaw-forget-staging-e2e', version: '1.0.0' }, { versionNegotiation: { mode: 'legacy' } });
  await client.connect(transport, { timeout: 180_000 });
  return client;
}

async function call(client, name, args) {
  const res = await client.callTool({ name, arguments: args }, { timeout: 600_000 });
  return JSON.parse(res.content.find((c) => c.type === 'text').text);
}

async function main() {
  const keys = deriveKeys(phrase);
  const authKeyHex = Buffer.from(keys.authKey).toString('hex');
  const owner = (await deriveSmartAccountAddress(phrase)).toLowerCase();
  const lsh = new LSHHasher(deriveLshSeed(phrase, keys.salt), getEmbeddingDims());
  const tagger = new KeyedTagger(keys.encryptionKey, keys.dedupKey, lsh);

  // Loads the embedding model once, in this process.
  await generateEmbedding('warm up');
  let client = await startServer();

  const billing = await (await fetch(`${STAGING_URL}/v1/billing/status?wallet_address=${owner}`, {
    headers: { Authorization: `Bearer ${authKeyHex}`, 'X-TotalReclaw-Client': 'mcp-server:forget-e2e' },
  })).json();
  if (!check('S0', 'staging billing: chain 100 and the staging V2 DataEdge',
    billing.chain_id === 100 && String(billing.data_edge_address).toLowerCase() === STAGING_V2_DATA_EDGE,
    { chain: billing.chain_id, edge: billing.data_edge_address })) {
    await client.close();
    return 2;
  }
  console.log(`account ${owner} (throwaway)`);

  /** Every active row of the vault, decrypted. */
  const vault = async () => {
    const rows = [];
    let after = null;
    let unreadable = 0;
    for (;;) {
      const page = await readActiveRowsPage(owner, after, 1000, STAGING_URL, authKeyHex);
      for (const r of page) {
        const hex = r.encryptedBlob.replace(/^0x/, '');
        if (hex.length === 0 || /^0+$/.test(hex)) continue;
        try {
          const blob = decrypt(Buffer.from(hex, 'hex').toString('base64'), keys.encryptionKey);
          rows.push({ id: toPayloadId(owner, r.id), hex, blob, obj: JSON.parse(blob), createdAt: r.createdAt });
        } catch {
          unreadable++;
        }
      }
      if (page.length < 1000) break;
      after = page[page.length - 1].id;
    }
    return { rows, unreadable };
  };
  const has = (v, id) => v.rows.some((r) => r.id === id);
  const mentions = (v, word) => v.rows.filter((r) => r.blob.toLowerCase().includes(word)).map((r) => r.id);

  // ── S1 ────────────────────────────────────────────────────────────────────
  const ids = {};
  for (const [key, text, force] of [
    ['scuba', SCUBA], ['birds', BIRDS], ['mixed', MIXED, true], ['unrelated', UNRELATED], ['diet', DIET],
  ]) {
    const res = await call(client, 'totalreclaw_remember', { fact: text, ...(force ? { force: true } : {}) });
    ids[key] = res.results?.[0]?.fact_id;
    check('S1', `remember ${key}`, res.success === true && !!ids[key], res);
  }

  const libraryPayload = async (blobPlaintext, text) => {
    const embedding = await generateEmbedding(text);
    const id = JSON.parse(blobPlaintext).id;
    return {
      id,
      timestamp: new Date().toISOString(),
      owner,
      encryptedBlob: Buffer.from(encrypt(blobPlaintext, keys.encryptionKey), 'base64').toString('hex'),
      blindIndices: tagger.factTags(text, embedding),
      decayScore: 1,
      source: 'e2e',
      contentFp: tagger.contentFp(`${id}:${text}`),
      agentId: 'mcp-server',
      encryptedEmbedding: encrypt(encodeEmbeddingPayload(embedding), keys.encryptionKey),
    };
  };
  ids.copy = crypto.randomUUID();
  ids.crystal = crypto.randomUUID();
  ids.digest = crypto.randomUUID();
  const crystalText = 'The user wants to get a scuba diving certification. They also booked a dentist visit in May.';
  const crystal = buildV1ClaimBlob({
    id: ids.crystal, text: crystalText, type: 'summary', source: 'derived', scope: 'personal', importance: 8,
    metadata: { subtype: 'session_crystal', session_id: 'e2e-1', key_outcomes: ['Booked a dentist visit'], topics_discussed: ['scuba diving certification', 'dentist'] },
  });
  const digestText = `Digest: ${SCUBA}`;
  const digest = JSON.stringify({ t: digestText, c: 'dig', cf: 1, i: 5, sa: 'e2e', ea: new Date().toISOString() });
  const payloads = [
    await libraryPayload(buildV1ClaimBlob({ id: ids.copy, text: SCUBA, type: 'claim', source: 'user' }), SCUBA),
    await libraryPayload(crystal, crystalText),
    { ...(await libraryPayload(JSON.stringify({ id: ids.digest, ...JSON.parse(digest) }), digestText)), id: ids.digest },
  ];
  const stored = await submitFactBatchOnChain(payloads.map(encodeRecordKeyed), {
    relayUrl: STAGING_URL,
    mnemonic: phrase,
    chainId: 100,
    dataEdgeAddress: billing.data_edge_address,
    entryPointAddress: '0x0000000071727De22E5E9d8BAf0edAc6f37da032',
    cachePath: path.join(tmp, 'cache'),
    authKeyHex,
    walletAddress: owner,
  });
  check('S1', 'library store of the copy, the Crystal and a digest', stored.success === true, stored.txHash);

  const all = ['scuba', 'birds', 'mixed', 'unrelated', 'diet', 'copy', 'crystal', 'digest'];
  const before = await waitFor(async () => {
    const v = await vault();
    return all.every((k) => has(v, ids[k])) ? v : false;
  });
  if (!check('S1', 'all 8 rows are active and readable', before && before.unreadable === 0, before && before.rows.length)) return 1;
  const row = (v, id) => v.rows.find((r) => r.id === id);
  const oldCrystal = row(before, ids.crystal);

  // ── S2 ────────────────────────────────────────────────────────────────────
  const f1 = await call(client, 'totalreclaw_forget', { memory_id: ids.scuba });
  check('S2', 'forget scuba: complete', f1.complete === true && f1.deleted_count === 1 && f1.unreadable === 0, f1);
  check('S2', 'copy and digest removed in the same forget', [ids.copy, ids.digest].every((i) => f1.also_removed?.includes(i)), f1.also_removed);
  const newCrystal = f1.rewritten?.find((r) => r.id === ids.crystal)?.new_id;
  check('S2', 'the Crystal was rewritten', !!newCrystal, f1.rewritten);
  const after = await waitFor(async () => {
    const v = await vault();
    return mentions(v, 'scuba').length === 0 && has(v, newCrystal) ? v : false;
  });
  check('S2', 'no active row mentions scuba; none unreadable', after && after.unreadable === 0, after ? after.rows.length : mentions(await vault(), 'scuba'));
  if (after) {
    check('S2', 'the unrelated fact is unchanged', row(after, ids.unrelated)?.hex === row(before, ids.unrelated).hex);
    const cleaned = row(after, newCrystal);
    const expected = {
      ...oldCrystal.obj,
      id: newCrystal,
      superseded_by: ids.crystal,
      text: 'They also booked a dentist visit in May.',
      metadata: { ...oldCrystal.obj.metadata, topics_discussed: ['dentist'] },
    };
    const sorted = (o) => JSON.stringify(o, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
    check('S2', 'the cleaned Crystal keeps every other field', cleaned && sorted(cleaned.obj) === sorted(expected), cleaned?.obj);
    check('S2', "its public createdAt is the old row's", cleaned?.createdAt === oldCrystal.createdAt, [cleaned?.createdAt, oldCrystal.createdAt]);
  }

  // ── S3 ────────────────────────────────────────────────────────────────────
  const f2 = await call(client, 'totalreclaw_forget', { memory_id: ids.diet });
  check('S3', 'forget diet: complete', f2.complete === true, f2);
  const count = (await vault()).rows.length;
  for (const [name, note] of [['scuba', SCUBA_NOTE], ['diet', DIET_NOTE]]) {
    const res = await call(client, 'totalreclaw_remember', { fact: note });
    check('S3', `the ${name} note: the tool asks`, res.confirmation_required === 'restates_forgotten' && res.stored === false, res);
  }
  await sleep(30_000);
  const later = await vault();
  check('S3', 'nothing new was stored', later.rows.length <= count && mentions(later, 'scuba').length === 0, [count, later.rows.length]);

  // ── S4 ────────────────────────────────────────────────────────────────────
  const f3 = await call(client, 'totalreclaw_forget', { memory_id: ids.birds });
  check('S4', 'forget birdwatching: not complete, the mixed fact remains',
    f3.complete === false && f3.reason === 'remaining' && f3.remaining?.some((r) => r.id === ids.mixed), f3);
  const rep = await call(client, 'totalreclaw_remember', { fact: WITHOUT_BIRDS, replaces: ids.mixed });
  check('S4', 'saved again without birdwatching, with replaces', rep.success === true && rep.replaced === 1, rep);
  await waitFor(async () => {
    const v = await vault();
    return !has(v, ids.mixed) && !has(v, ids.birds);
  });
  const f4 = await call(client, 'totalreclaw_forget', { memory_id: ids.birds });
  check('S4', 'forget the same id again: complete', f4.complete === true && f4.writes_used === 0, f4);
  const end = await vault();
  check('S4', 'no active row mentions birdwatching; none unreadable', mentions(end, 'birdwatching').length === 0 && end.unreadable === 0, mentions(end, 'birdwatching'));
  check('S4', 'no log line of the forget or the write check holds fact text',
    !stderr.split('\n').some((l) => /^\[forget/.test(l) && /scuba|birdwatching|dietary/i.test(l)));

  // ── S6: a forget during a running remember of 15 facts ────────────────────
  const SAIL = 'User is learning to sail a dinghy on weekends';
  const SAIL_COPY = 'The user is learning to sail a dinghy on weekends';
  const NEIGHBOURS = [
    "User's favourite bread is sourdough rye",
    'User cycles to the office on Tuesdays',
    'User is reading a history of the Ottoman empire',
    'User keeps two beehives in the garden',
    "User's sister lives in Porto",
    'User prefers aisle seats on long flights',
    'User is renovating the kitchen this autumn',
    'User plays the cello in an amateur orchestra',
    'User wants to visit the Azores next summer',
    'User drinks green tea after lunch',
    "User's car is a ten year old estate",
    'User volunteers at the local library',
    'User bakes a lemon cake for birthdays',
    'User is allergic to cat hair',
  ];
  const sail = await call(client, 'totalreclaw_remember', { fact: SAIL });
  const sailId = sail.results?.[0]?.fact_id;
  check('S6', 'remember the sailing fact', sail.success === true && !!sailId, sail);
  await waitFor(async () => has(await vault(), sailId));
  const facts = NEIGHBOURS.map((text) => ({ text }));
  facts.splice(7, 0, { text: SAIL_COPY, force: true });
  const running = call(client, 'totalreclaw_remember', { facts });
  const f5 = await call(client, 'totalreclaw_forget', { memory_id: sailId });
  const batch = await running;
  const stored15 = await waitFor(async () => {
    const v = await vault();
    return NEIGHBOURS.every((t) => v.rows.some((r) => r.obj.text === t)) && !has(v, sailId) ? v : false;
  });
  check('S6', 'the 14 neighbours are stored and the sailing fact is gone', !!stored15, batch);
  await sleep(30_000);
  const left = mentions(await vault(), 'dinghy');
  const skipped = (batch.results ?? []).filter((r) => r.success !== true);
  if (left.length === 0) {
    check('S6', `the copy is not active; a result says so (remember skipped ${skipped.map((r) => r.action).join() || 'none'}, forget removed ${f5.also_removed?.length ?? 0} more)`,
      f5.complete === true && (skipped.length === 1 || f5.also_removed?.length > 0), { batch, f5 });
  } else {
    check('S6', 'the copy landed, and the forget lists it and is not complete',
      f5.complete === false && left.every((i) => f5.remaining?.some((r) => r.id === i)), { left, f5 });
    const again = await call(client, 'totalreclaw_forget', { memory_id: sailId });
    check('S6', 'forget the same id again', again.deleted_count !== undefined && again.error === undefined, again);
    await sleep(30_000);
  }
  check('S6', 'no active row mentions the dinghy at the end', mentions(await vault(), 'dinghy').length === 0, mentions(await vault(), 'dinghy'));
  check('S6', 'no forget log line holds fact text', !stderr.split('\n').some((l) => /^\[forget/.test(l) && /dinghy/i.test(l)));

  // ── S5 ────────────────────────────────────────────────────────────────────
  await client.close();
  client = await startServer();
  const recall = await call(client, 'totalreclaw_recall', { query: 'scuba diving certification' });
  check('S5', 'new session: recall answers, with no scuba', !recall.error && Array.isArray(recall.memories) && recall.memories.length > 0 && !/scuba/i.test(JSON.stringify(recall.memories)), recall);
  const context = await client.readResource({ uri: 'memory://context/summary' });
  check('S5', 'the recalled context has no scuba', !/scuba/i.test(JSON.stringify(context)), context);
  await client.close();
  return failed === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.log(`FAIL [run] ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`);
} finally {
  // The phrase reaches the server only through its environment: no file may hold it.
  const words = phrase.split(' ');
  const triples = words.slice(0, -2).map((w, i) => `${w}[^a-z]+${words[i + 1]}[^a-z]+${words[i + 2]}`);
  const re = new RegExp(triples.join('|'), 'i');
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : e.isFile() && re.test(fs.readFileSync(path.join(d, e.name), 'latin1')) ? [e.name] : []);
  const hits = walk(tmp);
  if (!check('end', 'no file in the temp directory holds the phrase', hits.length === 0 && !re.test(stderr), hits)) code = 1;
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(code);
}
