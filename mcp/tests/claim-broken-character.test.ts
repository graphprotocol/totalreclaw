/** Half a surrogate pair, from a host or from a cut at a length limit, must not stop a write. */
import { buildV1ClaimBlob } from '../src/claims-helper';

test('a claim with half a character is built in a clean form', () => {
  const half = '\u{1F600}'.slice(0, 1);
  const blob = JSON.parse(
    buildV1ClaimBlob({
      text: `User likes the park ${half}`,
      reasoning: `it is near ${half}`,
      type: 'summary',
      source: 'derived',
      metadata: { key_outcomes: [`walked ${half}`], session_id: half },
    }),
  );
  expect(blob.text).toBe('User likes the park \ufffd');
  expect(blob.reasoning).toBe('it is near \ufffd');
  expect(blob.metadata).toEqual({ key_outcomes: ['walked \ufffd'], session_id: '\ufffd' });
});

test('text without a broken character keeps the same bytes', () => {
  const input = {
    id: '00000000-0000-4000-8000-000000000001',
    createdAt: '2026-12-23T00:00:00.000Z',
    text: 'User likes tea \u{1F375}, \u8336, \u0447\u0430\u0439 and \u0634\u0627\u064a',
    type: 'claim' as const,
    source: 'user' as const,
    reasoning: 'family habit \u{1F468}\u200d\u{1F469}',
    entities: [{ name: 'Zo\u00eb \u{1F41D}', type: 'person' as const }],
    metadata: { key_outcomes: ['\u65c5\u884c \u2708\ufe0f'], nested: { n: 1, ok: true, none: null } },
  };
  // The bytes the builder gave before the cleaning step was added.
  expect(buildV1ClaimBlob(input)).toBe(
    '{"id":"00000000-0000-4000-8000-000000000001","text":"User likes tea 🍵, 茶, чай and شاي","type":"claim","source":"user","created_at":"2026-12-23T00:00:00.000Z","entities":[{"name":"Zoë 🐝","type":"person"}],"reasoning":"family habit 👨‍👩","schema_version":"1.0","metadata":{"key_outcomes":["旅行 ✈️"],"nested":{"n":1,"ok":true,"none":null}}}',
  );
});
