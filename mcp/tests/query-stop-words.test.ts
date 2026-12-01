/**
 * Query stop-word filter (plan 2026-12-01, P2). Recall and the write-gate
 * candidate query use generateQueryBlindIndices; the indices stored with a
 * fact keep generateBlindIndices.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateBlindIndices, generateQueryBlindIndices } from '../src/subgraph/crypto.js';

const INDEX_SRC = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8');

describe('generateQueryBlindIndices wrapper', () => {
  it('drops stop-word trapdoors and keeps the kept tokens hash-identical', () => {
    const q = generateQueryBlindIndices('what is my dog name');
    const full = generateBlindIndices('what is my dog name');
    expect(q.length).toBeGreaterThan(0);
    expect(q.length).toBeLessThan(full.length);
    const fullSet = new Set(full);
    for (const h of q) expect(fullSet.has(h)).toBe(true);
    const dog = new Set(generateBlindIndices('dog'));
    for (const h of dog) expect(q).toContain(h);
    const stop = generateBlindIndices('what');
    for (const h of stop) expect(q).not.toContain(h);
  });

  it('a query made only of stop words keeps the unfiltered list', () => {
    expect(generateQueryBlindIndices('who am I')).toEqual(generateBlindIndices('who am I'));
  });

  it('the write-side function still indexes stop words', () => {
    const w = generateBlindIndices('the dog');
    for (const h of generateBlindIndices('the')) expect(w).toContain(h);
  });
});

describe('call-site wiring in index.ts', () => {
  it('recall builds its word trapdoors with the query function', () => {
    expect(INDEX_SRC).toMatch(/const wordTrapdoors = generateQueryBlindIndices\(query\.trim\(\)\)/);
    expect(INDEX_SRC).not.toMatch(/generateBlindIndices\(query\.trim\(\)\)/);
  });

  it('both write-gate sites query with the separate query list, not allIndices', () => {
    expect(INDEX_SRC).toMatch(/const gateQueryIndices = \[\.\.\.generateQueryBlindIndices\(item\.text\), \.\.\.lshIndices\]/);
    expect(INDEX_SRC).toContain('explicitDepsFor(gateQueryIndices)');
    expect(INDEX_SRC).toMatch(/loadDedupCandidates\(state, gateQueryIndices\)/);
    expect(INDEX_SRC).toMatch(/explicitDepsFor = \(queryIndices: string\[\]\)[^]*?loadDedupCandidates\(state, queryIndices\)/);
    expect(INDEX_SRC).not.toMatch(/loadDedupCandidates\(state, allIndices\)/);
    expect(INDEX_SRC).not.toContain('explicitDepsFor(allIndices)');
  });

  it('the stored blind indices stay the write-side list', () => {
    expect(INDEX_SRC).toMatch(/const wordIndices = generateBlindIndices\(item\.text\);/);
    expect(INDEX_SRC).toMatch(/blindIndices: allIndices,/);
    const gateDecl = INDEX_SRC.indexOf('const gateQueryIndices');
    expect(gateDecl).toBeGreaterThan(0);
    expect(INDEX_SRC.slice(gateDecl, gateDecl + 400)).not.toMatch(/blindIndices/);
  });
});
