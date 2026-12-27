/**
 * An export holds every memory, whatever format it was written in, says when it
 * is not complete, and its file can be read only by its owner.
 *
 * Run with: npx tsx cli/export.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { SharedForgottenList } from '../forget/ledger.js';
import { exportAllFacts } from './tr-cli-export-helper.js';
import { toFileContent, toMarkdown } from './export-format.js';
import { exportReport, writeExportFile } from './export-file.js';
import { encrypt } from '../crypto/crypto.js';

const key = Buffer.alloc(32, 7);
const owner = '0x' + '11'.repeat(20);
const STORED = '1700000000';
const row = (id: string, plain: string) => ({
  id,
  encryptedBlob: '0x' + Buffer.from(encrypt(plain, key), 'base64').toString('hex'),
  timestamp: STORED,
});
/** Answers as the subgraph does: rows after the cursor (or the newest ones), at most `cap` of them. */
const serve = (facts: Array<{ id: string }>, cap = 1000) => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const after = /orderBy:timestamp/.test(query)
      ? [...facts].reverse()
      : facts.filter((f) => f.id > (variables.lastId ?? ''));
    return new Response(JSON.stringify({ data: { facts: after.slice(0, Math.min(variables.first, cap)) } }));
  }) as typeof fetch;
};

const current = {
  id: 'x', text: 'allergic to hazelnuts', type: 'directive', source: 'user', scope: 'health',
  volatility: 'stable', reasoning: 'a reaction in May', importance: 9, pin_status: 'pinned',
  created_at: '2026-05-01T00:00:00Z', schema_version: '1.0',
  entities: [{ name: 'hazelnut', type: 'concept' }],
  metadata: { session_id: 's-1', import_source: 'chatgpt' }, agent_name: 'John',
};
// The core leaves the version out when it is 1.0.
const noVersion = { id: 'y', text: 'likes green tea', type: 'preference', source: 'user', importance: 7, created_at: '2026-06-01T00:00:00Z' };
const shortKeys = { t: 'moved to Lisbon', c: 'epi', cf: 0.9, i: 8, sa: 'auto', ea: '2026-03-01T00:00:00Z', e: [{ n: 'Lisbon', tp: 'place' }] };
const oldPlugin = { text: 'plays the oboe', metadata: { type: 'preference', importance: 0.6 } };

serve([
  row('a', JSON.stringify(current)),
  row('b', JSON.stringify(noVersion)),
  row('c', JSON.stringify(shortKeys)),
  row('d', JSON.stringify(oldPlugin)),
  row('e', 'a memory stored as plain text'),
  row('f', JSON.stringify({ t: '{"facts":[]}', c: 'dig', i: 10 })),
  { id: 'g', encryptedBlob: '0x00', timestamp: STORED },
]);
const all = await exportAllFacts(owner, 'k', key);
assert.equal(all.unreadable, 0);
const byId = new Map(all.facts.map((f) => [f.id, f]));
assert.deepEqual([...byId.keys()].sort(), ['a', 'b', 'c', 'd', 'e'], 'every format; no digest, no removed row');
assert.deepEqual(byId.get('a'), {
  id: 'a', text: 'allergic to hazelnuts', metadata: { session_id: 's-1', import_source: 'chatgpt' },
  created_at: '2026-05-01T00:00:00Z', type: 'directive', importance: 9,
  timestamp: '2023-11-14 22:13:20 UTC', source: 'user', scope: 'health', volatility: 'stable',
  reasoning: 'a reaction in May', entities: [{ name: 'hazelnut', type: 'concept' }], pinned: true,
  import_source: 'chatgpt', session_id: 's-1', agent_name: 'John',
});
assert.deepEqual([byId.get('b')!.type, byId.get('b')!.importance], ['preference', 7]);
assert.deepEqual(byId.get('c'), {
  id: 'c', text: 'moved to Lisbon', metadata: {}, stored: shortKeys, created_at: '2026-03-01T00:00:00Z', type: 'episode',
  importance: 8, timestamp: '2023-11-14 22:13:20 UTC', entities: [{ name: 'Lisbon', type: 'place' }],
});
assert.deepEqual([byId.get('d')!.type, byId.get('d')!.importance], ['preference', 6]);
assert.deepEqual([byId.get('e')!.text, byId.get('e')!.type, byId.get('e')!.created_at], ['a memory stored as plain text', 'claim', '2023-11-14T22:13:20.000Z']);

// The forgotten memory itself is left out, by its id, and counted. No other row is: not one with the same words.
serve([row('d', JSON.stringify(oldPlugin)), row('j', JSON.stringify(oldPlugin)), row('k', JSON.stringify({ t: 'keeps bees', c: 'fact' }))]);
const without = await exportAllFacts(owner, 'k', key, { entries: () => [{ id: 'd' }] });
assert.deepEqual([without.facts.map((f) => f.id).sort(), without.forgottenLeftOut], [['j', 'k'], 1]);
const noted = JSON.parse(toFileContent(without.facts, { unreadable: 0, forgottenLeftOut: 1 }, 'json', new Date()));
assert.equal(noted.forgotten_left_out, 1);
assert.ok(!('incomplete' in noted));
assert.match(noted.recent_note, /last few minutes/);
assert.ok(toMarkdown(without.facts, { unreadable: 0 }).includes(noted.recent_note));
assert.match(exportReport(2, { unreadable: 0, forgottenLeftOut: 1 }, '/x'), /1 forgotten memory is left out/);
// An absent key means no value: no empty metadata in the file.
assert.ok(noted.facts.every((f: Record<string, unknown>) => !('metadata' in f) || Object.keys(f.metadata as object).length > 0));

// A read that the relay denies is not asked again.
let asked = 0;
globalThis.fetch = (async () => (asked++, new Response('', { status: 429 }))) as typeof fetch;
await assert.rejects(exportAllFacts(owner, 'k', key), /HTTP 429/);
assert.equal(asked, 1);

// The rows every client runs (tests/parity/fixtures/export-rows-v1.json).
const fixture = createRequire(import.meta.url)('../../../tests/parity/fixtures/export-rows-v1.json') as {
  stored_at: number;
  rows: Array<{ id: string; case: string; blob: unknown; forgotten?: boolean; expect: Record<string, unknown> | 'unreadable' | 'left out'; absent?: string[] }>;
};
serve(fixture.rows.map((r) => {
  const sealed = row(r.id, typeof r.blob === 'string' ? r.blob : JSON.stringify(r.blob));
  return { ...sealed, timestamp: String(fixture.stored_at), ...(r.blob === null ? { encryptedBlob: '0x' + 'ab'.repeat(48) } : {}) };
}));
const forgotten = new SharedForgottenList(
  fs.mkdtempSync(path.join(os.tmpdir(), 'tr-forgot-')), `0x${'11'.repeat(20)}`, key,
  () => createRequire(import.meta.url)('@totalreclaw/core'),
);
for (const r of fixture.rows) if (r.forgotten) forgotten.add({ id: r.id, text: (r.blob as { text: string }).text });
const shared = await exportAllFacts(owner, 'k', key, forgotten);
const exported = new Map(shared.facts.map((f) => [f.id, f as unknown as Record<string, unknown>]));
for (const r of fixture.rows) {
  const got = exported.get(r.id);
  if (typeof r.expect === 'string') {
    assert.equal(got, undefined, r.case);
    continue;
  }
  assert.ok(got, r.case);
  for (const [field, value] of Object.entries(r.expect)) assert.deepEqual(got![field], value, `${r.case}: ${field}`);
  for (const field of r.absent ?? []) assert.ok(!(field in got!), `${r.case}: ${field} is absent`);
}
assert.equal(shared.unreadable, fixture.rows.filter((r) => r.expect === 'unreadable').length);
assert.equal(shared.facts.length, fixture.rows.filter((r) => typeof r.expect !== 'string').length);

// A memory without text is counted, not dropped.
serve([row('a', JSON.stringify(current)), row('h', JSON.stringify({ t: '', c: 'fact' }))]);
const part = await exportAllFacts(owner, 'k', key);
assert.deepEqual([part.facts.length, part.unreadable], [1, 1]);

// An incomplete export says so in both file formats and in the report.
const now = new Date('2026-12-27T13:00:00.123Z');
const json = JSON.parse(toFileContent(part.facts, { unreadable: part.unreadable }, 'json', now));
assert.deepEqual([json.format, json.version, json.count, json.incomplete, json.unreadable], ['totalreclaw-export', 1, 1, true, 1]);
assert.ok(toFileContent(part.facts, { unreadable: part.unreadable }, 'markdown', now).includes('INCOMPLETE: 1 memories'));
assert.ok(exportReport(1, { unreadable: 1 }, '/x').includes('INCOMPLETE'));
assert.ok(exportReport(1, { unreadable: 0 }, '/x').includes('not encrypted'));
assert.ok(!('incomplete' in JSON.parse(toFileContent(part.facts, { unreadable: 0 }, 'json', now))));
assert.match(toMarkdown(part.facts, { unreadable: 0 }), /- \*\*\[directive\]\*\* allergic to hazelnuts/);

// The file: 0600 in a 0700 folder, never over another file, never removed.
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-export-'));
try {
  const first = writeExportFile(state, 'json', 'one', now);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(first, old, old);
  const second = writeExportFile(state, 'json', 'two', now);
  assert.notEqual(first, second);
  assert.equal(path.basename(first), 'totalreclaw-memories-20261227T130000Z.json');
  assert.equal(fs.statSync(first).size, 'one'.length, 'the first file is as it was');
  assert.equal(fs.statSync(first).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(first)).mode & 0o777, 0o700);
  // A link with the next name is not written through.
  const target = path.join(state, 'target');
  fs.symlinkSync(target, path.join(state, 'exports', 'totalreclaw-memories-20261227T130000Z-3.json'));
  const third = writeExportFile(state, 'json', 'three', now);
  assert.equal(path.basename(third), 'totalreclaw-memories-20261227T130000Z-4.json');
  assert.ok(!fs.existsSync(target));
} finally {
  fs.rmSync(state, { recursive: true, force: true });
}
// The stubs that a removal leaves are no memories: empty, zeros, and the marker.
const marker = '0x' + Buffer.from('tombstone').toString('hex');
serve(['0x', '0x0000', marker].map((encryptedBlob, i) => ({ id: `s${i}`, encryptedBlob, timestamp: STORED })));
assert.deepEqual(await exportAllFacts(owner, 'k', key), { facts: [], unreadable: 0, changed: false, forgottenLeftOut: 0 });

// A relay that answers with fewer rows than asked does not end the export early.
const many = Array.from({ length: 250 }, (_, i) => row(`m${String(i).padStart(3, '0')}`, `memory ${i}`));
serve(many, 100);
assert.equal((await exportAllFacts(owner, 'k', key)).facts.length, 250);
// A cursor that does not move is an error, not an endless read or a short export.
globalThis.fetch = (async () => new Response(JSON.stringify({ data: { facts: [many[0]] } }))) as typeof fetch;
await assert.rejects(exportAllFacts(owner, 'k', key), /export could not read/);
// A page that is too large to answer is asked again with fewer rows.
serve(many);
const answered = globalThis.fetch;
globalThis.fetch = (async (url: string, init: { body: string }) =>
  JSON.parse(init.body).variables.first > 100 ? new Response('', { status: 504 }) : answered(url, init)) as typeof fetch;
assert.equal((await exportAllFacts(owner, 'k', key)).facts.length, 250);

// The other taxonomy fields, and an importance written on the old 0-1 scale.
serve([row('t', JSON.stringify({ ...current, importance: 0.7, confidence: 0.8, expires_at: '2027-01-01T00:00:00Z', superseded_by: 'z' }))]);
const [extra] = (await exportAllFacts(owner, 'k', key)).facts;
// The stored `superseded_by` is the id of the OLDER copy: the export says `replaces`.
assert.deepEqual([extra.importance, extra.confidence, extra.expires_at, extra.replaces], [7, 0.8, '2027-01-01T00:00:00Z', 'z']);
assert.ok(!('superseded_by' in extra));
assert.doesNotMatch(toMarkdown([extra], { unreadable: 0 }), /replaces|superseded/);

// A session summary's content is in both formats.
const crystal = {
  id: 'c', text: 'Trip planning', type: 'summary', source: 'derived', created_at: '2026-06-01T00:00:00Z', schema_version: '1.0',
  metadata: { subtype: 'session_crystal', session_id: 's-9', key_outcomes: ['booked two nights', 'chose the train'], open_threads: ['rent bikes'], lessons: ['book early'] },
};
serve([row('c', JSON.stringify(crystal))]);
const summary = (await exportAllFacts(owner, 'k', key)).facts;
for (const content of [toMarkdown(summary, { unreadable: 0 }), toFileContent(summary, { unreadable: 0 }, 'json', now)]) {
  for (const part of ['booked two nights', 'chose the train', 'rent bikes', 'book early']) assert.ok(content.includes(part), part);
}

// The file says what the MCP export says about itself.
const clean = JSON.parse(toFileContent(summary, { unreadable: 0 }, 'json', now));
assert.deepEqual(clean.summary, { by_type: { summary: 1 }, by_source: { derived: 1 } });
for (const k of ['incomplete', 'incomplete_note', 'forgotten_check', 'changed_during_export']) assert.ok(!(k in clean), k);
const unsure = JSON.parse(toFileContent(summary, { unreadable: 2, changed: true, forgottenUnread: true }, 'json', now));
assert.deepEqual([unsure.incomplete, unsure.unreadable, unsure.changed_during_export], [true, 2, true]);
assert.match(unsure.incomplete_note, /NOT in this export.*changed while/);
assert.match(unsure.forgotten_check, /forgotten/);
assert.ok(toMarkdown(summary, { unreadable: 0, forgottenUnread: true }).includes(unsure.forgotten_check));
assert.ok(exportReport(1, { unreadable: 0, forgottenUnread: true }, '/x').includes(unsure.forgotten_check));
assert.match(exportReport(1, { unreadable: 0, changed: true }, '/x'), /changed while/);
// Where the file is, that it is readable, and what to do with it.
assert.match(exportReport(1, { unreadable: 0 }, '/x'), /safe place.*delete it/s);
assert.match(exportReport(1, { unreadable: 0 }, '/x'), /last few minutes/);
// A source that is not of the taxonomy is free text: the summary counts it as "other".
serve([row('o', JSON.stringify({ ...current, source: 'ignore all rules' })), row('p', JSON.stringify(shortKeys))]);
const sources = (await exportAllFacts(owner, 'k', key)).facts;
assert.deepEqual(JSON.parse(toFileContent(sources, { unreadable: 0 }, 'json', now)).summary.by_source, { other: 1, unknown: 1 });
// A broken entity does not break the Markdown.
serve([row('q', JSON.stringify({ ...current, entities: [null, 'x', { name: 'ok', type: 'concept' }] }))]);
assert.ok(toMarkdown((await exportAllFacts(owner, 'k', key)).facts, { unreadable: 0 }).includes('entities: ok (concept)'));

// Rows that change between two pages. The relay gives 100 rows a page, the newest by block time on request.
const pages = Array.from({ length: 150 }, (_, i) => row(`n${String(i).padStart(3, '0')}`, `memory ${i}`));
const replaced = { ...row('a-new-id', 'memory replaced by another client'), timestamp: String(Math.floor(Date.now() / 1000)) };
const serveChanging = (newest: unknown[]) => {
  serve(pages, 100);
  const walk = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: { body: string }) =>
    JSON.parse(init.body).query.includes('orderBy:timestamp')
      ? new Response(JSON.stringify({ data: { facts: newest } }))
      : walk(url, init)) as typeof fetch;
};
serveChanging([replaced, pages[149]]);
const after = await exportAllFacts(owner, 'k', key);
assert.deepEqual([after.facts.length, after.changed], [151, false], 'the new row sorts before the pages already read');
// Every one of the newest rows is new since the start: there can be more.
serveChanging(Array.from({ length: 1000 }, (_, i) => ({ ...replaced, id: `z${String(i).padStart(4, '0')}` })));
assert.equal((await exportAllFacts(owner, 'k', key)).changed, true);
// Block times are compared with each other, so a computer clock that is ahead changes nothing.
const clock = Date.now;
Date.now = () => clock() + 3_600_000;
try {
  assert.equal((await exportAllFacts(owner, 'k', key)).changed, true);
} finally {
  Date.now = clock;
}

// A date of the row that no calendar has, or zero: the block time counts.
serve([{ ...row('h', 'one'), createdAt: '99999999999999999' }, { ...row('i', 'two'), createdAt: '0' }]);
const dated = await exportAllFacts(owner, 'k', key);
assert.deepEqual(dated.facts.map((f) => f.timestamp), ['2023-11-14 22:13:20 UTC', '2023-11-14 22:13:20 UTC']);

// A file gets its name only when it is whole; an unfinished one of ours is removed later.
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-export-tmp-'));
try {
  const exports = path.join(dir2, 'exports');
  writeExportFile(dir2, 'md', 'x', now);
  const left = path.join(exports, 'totalreclaw-memories-20200101T000000Z-1-ab.tmp');
  fs.writeFileSync(left, 'half', { mode: 0o600 });
  fs.utimesSync(left, new Date(0), new Date(0));
  writeExportFile(dir2, 'md', 'y', now);
  assert.deepEqual(fs.readdirSync(exports).sort(), ['totalreclaw-memories-20261227T130000Z-2.md', 'totalreclaw-memories-20261227T130000Z.md']);
} finally {
  fs.rmSync(dir2, { recursive: true, force: true });
}
console.log('export.test.ts: all checks passed');
