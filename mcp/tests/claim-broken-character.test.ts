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
