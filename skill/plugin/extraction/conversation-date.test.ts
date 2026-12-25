// scanner-sim: allow — test only, excluded from the npm tarball. Replaces the network.
/**
 * The extraction and summary calls say when the conversation took place, only
 * when a message says so.
 *
 * Run: npx tsx extraction/conversation-date.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

const { dateNote, dateNoteFor, setDateTimeZone } = await import('./conversation-date.js');
const { extractFacts, extractFactsForCompaction, extractDebrief, extractCrystal } = await import('./extractor.js');
const { initLLMClient } = await import('../llm/llm-client.js');
const { readBatch } = await import('./session-gate.js');

const { cases } = JSON.parse(
  readFileSync(new URL('../../../tests/parity/fixtures/conversation-date-note-v1.json', import.meta.url), 'utf8'),
);
for (const c of cases) assert.equal(dateNote(c.date), c.note);

const at = (timestamp: unknown) => [{ role: 'user', content: 'a', timestamp }];
assert.match(dateNoteFor([...at('2024-03-09T23:59:00'), ...at('2024-03-10T00:01:00')]), /10 March 2024/);
assert.match(dateNoteFor(at('2024-03-10')), /10 March 2024/);
// More than a day apart: one date would be wrong for some of them.
assert.equal(dateNoteFor([...at('2024-03-04T10:00:00'), ...at('2024-03-07T10:00:00')]), '');
for (const t of [undefined, null, '', 'yesterday', NaN, 1710000000]) assert.equal(dateNoteFor(at(t)), '');
// The host's time zone decides the date; one it does not know is ignored.
setDateTimeZone('Pacific/Auckland');
assert.match(dateNoteFor(at(Date.parse('2024-03-10T20:00:00Z'))), /11 March 2024/);
setDateTimeZone('America/Los_Angeles');
assert.match(dateNoteFor(at(Date.parse('2024-03-10T02:00:00Z'))), /09 March 2024/);
setDateTimeZone('Not/AZone');
assert.match(dateNoteFor(at('2024-03-10T12:00:00')), /10 March 2024/);
setDateTimeZone(undefined);

// A part of an old session or import chunk keeps its time.
const read = readBatch(at('2024-03-10T12:00:00'), (m) => m as { role: string; content: string });
assert.match(dateNoteFor(read.batch), /10 March 2024/);

initLLMClient({ primaryModel: 'zai/m', openclawProviders: { zai: { baseUrl: 'https://llm.invalid/v1', apiKey: 'k' } } });
const sent: string[] = [];
globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
  sent.push(JSON.parse(init.body).messages.at(-1).content);
  return new Response(JSON.stringify({ choices: [{ message: { content: '[]' }, finish_reason: 'stop' }] }));
}) as unknown as typeof fetch;
const turns = (timestamp?: string) => Array.from({ length: 10 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user', content: `message number ${i} about the family picnic`, timestamp,
}));
for (const call of [
  (m: unknown[]) => extractFacts(m, 'turn'),
  (m: unknown[]) => extractFactsForCompaction(m),
  (m: unknown[]) => extractDebrief(m, []),
  (m: unknown[]) => extractCrystal(m, []),
]) {
  sent.length = 0;
  await call(turns('2024-03-10T12:00:00'));
  assert.match(sent[0], /\[This conversation took place on Sunday, 10 March 2024\.[^\]]*\]\n\n\[user\]:/);
  sent.length = 0;
  await call(turns());
  assert.doesNotMatch(sent[0], /took place/);
}

// An import part has the time of its chunk, or none.
assert.match(readFileSync(new URL('../import/import-runtime.ts', import.meta.url), 'utf8'), /toParts\(chunk\.messages, chunk\.timestamp\)/);
// Each imported message keeps its own time, and a Gemini HTML time keeps its local date.
const { ChatGPTAdapter } = await import('../import-adapters/chatgpt-adapter.js');
const node = (id: string, parent: string | null, children: string[], text: string, create_time: number) => ({
  id, parent, children, message: { author: { role: 'user' }, content: { content_type: 'text', parts: [text] }, create_time },
});
const chat = await new ChatGPTAdapter().parse({
  content: JSON.stringify([{ title: 't', create_time: Date.parse('2024-01-10T12:00:00Z') / 1000, mapping: {
    a: node('a', null, ['b'], 'first message here', Date.parse('2024-01-10T12:00:00Z') / 1000),
    b: node('b', 'a', [], 'second message here', Date.parse('2024-06-20T12:00:00Z') / 1000),
  } }]),
});
assert.deepEqual(chat.chunks[0].messages.map((m) => m.timestamp?.slice(0, 10)), ['2024-01-10', '2024-06-20']);
const { GeminiAdapter } = await import('../import-adapters/gemini-adapter.js');
const gemini = await new GeminiAdapter().parse({
  content: '<html><body><div class="outer-cell mdl-cell"><div class="mdl-grid"><div class="header-cell"><p>Gemini Apps</p></div>'
    + '<div class="content-cell mdl-cell mdl-cell--6-col mdl-typography--body-1">Prompted\u00a0I moved to Porto<br>1 Apr 2024, 23:39:00 WEST<br><p>Noted.</p></div></div></div></body></html>',
});
assert.ok(gemini.chunks.length > 0);
for (const c of gemini.chunks) assert.doesNotMatch(c.timestamp ?? '', /\+00:00$/);
console.log('# conversation date: ok');
