/**
 * Query stop-word filter (plan 2026-12-01, P2) on the keyed path (internal#573).
 *
 * Managed mode computes every trapdoor through `KeyedTagger`: recall and the
 * write-gate candidate query call `queryTrapdoors` (core
 * `generateSearchTrapdoorsKeyed`), and the tags stored with a fact keep
 * `factTags`. The unkeyed `generateQueryBlindIndices` / `generateBlindIndices`
 * are gone from `mcp/src` (see `no-client-hashing-573.test.ts`).
 *
 * The stop-word filter on the keyed path ships with core PR #910
 * (`WasmBlindIndexer.queryStemTags`), which is in no published core yet: the
 * tests that need it are skipped, with that reason, until the installed
 * `@totalreclaw/core` has it. The call-site checks run on every core.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WasmBlindIndexer } from '@totalreclaw/core';
import { KeyedTagger } from '../src/subgraph/keyed-tags';
import { fx, makeFixtureTagger } from './helpers/keyed-fixture';

const INDEX_SRC = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8');
const EMB: number[] = fx.lsh.embedding;

// Not in the installed core's types until core PR #910 ships: probe the prototype.
const indexerProto = WasmBlindIndexer.prototype as unknown as Record<string, unknown>;
const hasQueryStemTags = typeof indexerProto.queryStemTags === 'function';
const SKIP_SUFFIX =
  ' [skipped: the installed @totalreclaw/core has no queryStemTags; the keyed stop-word filter ships with core PR #910]';
/** `it`, or a skip that names the reason, when the installed core cannot filter. */
const needsFilter: typeof it = hasQueryStemTags
  ? it
  : ((name: string, fn: () => void) => it.skip(name + SKIP_SUFFIX, fn)) as typeof it;

describe('keyed query trapdoors', () => {
  const tagger: KeyedTagger = makeFixtureTagger();

  needsFilter("drop the stop-word stem tags and keep the kept tokens' tags", () => {
    const q = tagger.queryTrapdoors('what is my dog name', EMB, []);
    const full = tagger.factTags('what is my dog name', EMB, []); // the write-side list: every token
    expect(q.length).toBeGreaterThan(0);
    expect(q.length).toBeLessThan(full.length);
    for (const h of q) expect(full).toContain(h);
    for (const h of tagger.factTags('dog')) expect(q).toContain(h);
    for (const h of tagger.factTags('what')) expect(q).not.toContain(h);
  });

  needsFilter('a query made only of stop words keeps the unfiltered list', () => {
    expect(tagger.queryTrapdoors('who am I', EMB, [])).toEqual(tagger.factTags('who am I', EMB, []));
  });

  it('the write-side tag list still indexes stop words', () => {
    const w = tagger.factTags('the dog');
    const stop = tagger.factTags('the');
    expect(stop.length).toBeGreaterThan(0);
    for (const h of stop) expect(w).toContain(h);
  });

  it('every trapdoor is a keyed tag: none equals a legacy unkeyed value', () => {
    const banned = new Set<string>([
      ...fx.legacy_sha256.tokens, ...fx.legacy_sha256.stems, ...fx.legacy_sha256.entities, ...fx.legacy_sha256.lsh,
    ]);
    const produced = [
      ...tagger.queryTrapdoors('what is my dog name', EMB, []),
      ...tagger.factTags('what is my dog name', EMB, []),
    ];
    expect(produced.length).toBeGreaterThan(0);
    expect(produced.filter((t) => banned.has(t))).toEqual([]);
  });
});

describe('call-site wiring in index.ts', () => {
  it('recall builds its trapdoors with the keyed query trapdoors, never the write-side list', () => {
    expect(INDEX_SRC).toContain('const allTrapdoors = state.tagger.queryTrapdoors(query.trim(), queryEmbedding, [])');
    expect(INDEX_SRC).not.toMatch(/factTags\(query\.trim\(\)/);
  });

  it('both write-gate sites query with the keyed search trapdoors, not the stored fact tags', () => {
    expect(INDEX_SRC).toMatch(/const gateQueryIndices = state\.tagger\.queryTrapdoors\(item\.text, embedding, \[\]\)/);
    expect(INDEX_SRC).toContain('explicitDepsFor(gateQueryIndices)');
    expect(INDEX_SRC).toMatch(/loadDedupCandidates\(state, gateQueryIndices\)/);
    expect(INDEX_SRC).toMatch(/explicitDepsFor = \(queryIndices: string\[\]\)[^]*?loadDedupCandidates\(state, queryIndices\)/);
    expect(INDEX_SRC).not.toMatch(/loadDedupCandidates\(state, allIndices\)/);
    expect(INDEX_SRC).not.toContain('explicitDepsFor(allIndices)');
  });

  it('the stored blind indices stay the write-side tag list', () => {
    expect(INDEX_SRC).toMatch(/const allIndices = state\.tagger\.factTags\(item\.text, embedding, \[\]\);/);
    expect(INDEX_SRC).toContain('tags: allIndices,');
    const gateDecl = INDEX_SRC.indexOf('const gateQueryIndices');
    expect(gateDecl).toBeGreaterThan(0);
    expect(INDEX_SRC.slice(gateDecl, gateDecl + 400)).not.toMatch(/blindIndices/);
  });
});
