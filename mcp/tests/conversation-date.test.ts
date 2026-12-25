/** The extraction and summary calls say when the conversation took place, only when a message says so. */
import fs from 'fs';
import path from 'path';

import { dateNote, dateNoteFor, useUserTimeZone } from '../src/extraction/conversation-date';
import { extractFacts, extractFactsForCompaction, extractDebrief } from '../src/extraction/extractor';
import { initLLMClient } from '../src/extraction/llm-client';

const { cases } = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/conversation-date-note-v1.json'), 'utf8'),
);

describe('conversation date', () => {
  it('words the date as the shared cases do', () => {
    for (const c of cases) expect(dateNote(c.date)).toBe(c.note);
  });

  it("uses the time zone set in OpenClaw's settings, else the computer's", () => {
    const late = [{ role: 'user', content: 'a', timestamp: Date.parse('2024-03-10T20:00:00Z') }];
    useUserTimeZone({ defaults: { userTimezone: 'Pacific/Auckland' } });
    expect(dateNoteFor(late)).toContain('11 March 2024');
    useUserTimeZone(undefined);
    expect(dateNoteFor(late)).toBe(dateNote(new Intl.DateTimeFormat('en-CA').format(late[0].timestamp)));
    const index = fs.readFileSync(path.join(__dirname, '../src/index.ts'), 'utf8');
    expect(index).toContain('useUserTimeZone(settings.agents)');
  });

  it('takes the newest message time, one date for a chat past midnight', () => {
    const note = dateNoteFor([
      { role: 'user', content: 'a', timestamp: '2024-03-09T23:59:00' },
      { role: 'assistant', content: 'b', timestamp: '2024-03-10T00:01:00' },
    ]);
    expect(note).toContain('10 March 2024');
  });

  it('gives no line for messages more than a day apart', () => {
    expect(dateNoteFor([
      { role: 'user', content: 'a', timestamp: '2024-03-04T10:00:00' },
      { role: 'user', content: 'b', timestamp: '2024-03-07T10:00:00' },
    ])).toBe('');
  });

  it('gives no line when no time is known', () => {
    for (const t of [undefined, null, '', 'yesterday', NaN, 1710000000]) {
      expect(dateNoteFor([{ role: 'user', content: 'a', timestamp: t }])).toBe('');
    }
  });

  it('goes before the conversation text in each call', async () => {
    initLLMClient({ primaryModel: 'zai/m', openclawProviders: { zai: { baseUrl: 'https://llm.invalid/v1', apiKey: 'k' } } });
    const sent: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body).messages.at(-1).content);
      return new Response(JSON.stringify({ choices: [{ message: { content: '[]' }, finish_reason: 'stop' }] }));
    }) as unknown as typeof fetch;
    const turns = (timestamp?: string) => Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: `message number ${i} about the family picnic`, timestamp,
    }));
    try {
      for (const call of [
        (m: unknown[]) => extractFacts(m, 'turn'),
        (m: unknown[]) => extractFactsForCompaction(m),
        (m: unknown[]) => extractDebrief(m, []),
      ]) {
        sent.length = 0;
        await call(turns('2024-03-10T12:00:00'));
        expect(sent[0]).toMatch(/\[This conversation took place on Sunday, 10 March 2024\.[^\]]*\]\n\n\[user\]:/);
        sent.length = 0;
        await call(turns());
        expect(sent[0]).not.toContain('took place');
      }
    } finally {
      globalThis.fetch = real;
    }
  });
});
