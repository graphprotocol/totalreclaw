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
import { forgottenRows } from '../memory/forget-write-guard.js';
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
const serve = (facts: unknown[]) => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: { facts } }))) as typeof fetch;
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
  id: 'c', text: 'moved to Lisbon', metadata: {}, created_at: '2026-03-01T00:00:00Z', type: 'episode',
  importance: 8, timestamp: '2023-11-14 22:13:20 UTC', entities: [{ name: 'Lisbon', type: 'place' }],
});
assert.deepEqual([byId.get('d')!.type, byId.get('d')!.importance], ['preference', 6]);
assert.deepEqual([byId.get('e')!.text, byId.get('e')!.type, byId.get('e')!.created_at], ['a memory stored as plain text', 'claim', '2023-11-14T22:13:20.000Z']);

// A forgotten memory is not exported.
const without = await exportAllFacts(owner, 'k', key, (plain) => new Set(plain.flatMap((p, i) => (p.includes('oboe') ? [i] : []))));
assert.ok(!without.facts.some((f) => f.text === 'plays the oboe'));
assert.equal(without.facts.length, 4);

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
const shared = await exportAllFacts(owner, 'k', key, forgottenRows(forgotten));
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
const json = JSON.parse(toFileContent(part.facts, part.unreadable, 'json', now));
assert.deepEqual([json.format, json.version, json.count, json.incomplete, json.unreadable], ['totalreclaw-export', 1, 1, true, 1]);
assert.ok(toFileContent(part.facts, part.unreadable, 'markdown', now).includes('INCOMPLETE: 1 memories'));
assert.ok(exportReport(1, 1, '/x').includes('INCOMPLETE'));
assert.ok(exportReport(1, 0, '/x').includes('not encrypted'));
assert.ok(!('incomplete' in JSON.parse(toFileContent(part.facts, 0, 'json', now))));
assert.match(toMarkdown(part.facts, 0), /- \*\*\[directive\]\*\* allergic to hazelnuts/);

// The file: 0600 in a 0700 folder, never over another file, never removed.
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-export-'));
try {
  const first = writeExportFile(state, 'json', 'one', now);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(first, old, old);
  const second = writeExportFile(state, 'json', 'two', now);
  assert.notEqual(first, second);
  assert.equal(path.basename(first), 'openclaw-export-20261227T130000Z.json');
  assert.equal(fs.statSync(first).size, 'one'.length, 'the first file is as it was');
  assert.equal(fs.statSync(first).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(first)).mode & 0o777, 0o700);
  // A link with the next name is not written through.
  const target = path.join(state, 'target');
  fs.symlinkSync(target, path.join(state, 'exports', 'openclaw-export-20261227T130000Z-3.json'));
  const third = writeExportFile(state, 'json', 'three', now);
  assert.equal(path.basename(third), 'openclaw-export-20261227T130000Z-4.json');
  assert.ok(!fs.existsSync(target));
} finally {
  fs.rmSync(state, { recursive: true, force: true });
}
console.log('export.test.ts: all checks passed');
