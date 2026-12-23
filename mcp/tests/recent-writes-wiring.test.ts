import fs from 'node:fs';
import path from 'node:path';

// index.ts boots a stdio server on import, so the wiring is checked as source.
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');

describe('recent-writes wiring in index.ts', () => {
  test('remember, debrief, crystal debrief, forget and pin deps record their writes', () => {
    // sendTracked records what it sends (submitTracked); 4 call sites and the
    // helper. Rewrites go through submitRewrite, which also uses submitTracked.
    expect((src.match(/\bsendTracked\(/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(src).toContain('return submitTracked({');
    expect(src).toContain('await submitRewrite({');
  });
  test('forget, lookups and the subgraph lookup are wired', () => {
    const forget = src.slice(src.indexOf('async function handleForgetSubgraph'), src.indexOf('function buildPinDepsFromState'));
    expect(forget).toContain('submit: (payloads) => sendTracked(state, payloads)');
    expect(forget).toContain('recentWrites.entriesFor(');
    expect(forget).toContain('recentWrites.hides(');
    expect(src).toContain('createRewriteLookup(');
    expect(src).toContain('createForgetLookup(');
    expect(src).toContain('lookupFactById(');
  });
  test('resetPerAccountState clears the record', () => {
    const start = src.indexOf('function resetPerAccountState(');
    const body = src.slice(start, src.indexOf('\n}', start));
    expect(body).toContain('recentWrites.clear()');
  });
});
