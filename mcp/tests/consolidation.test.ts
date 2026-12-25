/**
 * Unit tests for near-duplicate detection.
 *
 * Run with:
 *   npx jest tests/consolidation.test.ts
 *   # or standalone:
 *   npx tsx tests/consolidation.test.ts
 *
 * Ported from skill/plugin/consolidation.test.ts.
 */

import {
  findNearDuplicate,
  shouldSupersede,
  getStoreDedupThreshold,
  STORE_DEDUP_MAX_CANDIDATES,
} from '../src/consolidation.js';
import type { DecryptedCandidate } from '../src/consolidation.js';

// Helper: create a DecryptedCandidate
function makeCandidate(
  overrides: Partial<DecryptedCandidate> & { id: string },
): DecryptedCandidate {
  return {
    text: `fact ${overrides.id}`,
    embedding: null,
    importance: 5,
    decayScore: 1.0,
    createdAt: 1000,
    version: 1,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// getStoreDedupThreshold tests
// ---------------------------------------------------------------------------

describe('getStoreDedupThreshold', () => {
  const envKey = 'TOTALRECLAW_STORE_DEDUP_THRESHOLD';

  afterEach(() => {
    delete process.env[envKey];
  });

  it('returns 0.85 by default', () => {
    delete process.env[envKey];
    expect(getStoreDedupThreshold()).toBeCloseTo(0.85, 10);
  });

  it('respects custom threshold from env var', () => {
    process.env[envKey] = '0.75';
    expect(getStoreDedupThreshold()).toBeCloseTo(0.75, 10);
  });

  it('falls back to default for invalid env var', () => {
    process.env[envKey] = 'not-a-number';
    expect(getStoreDedupThreshold()).toBeCloseTo(0.85, 10);
  });
});

// ---------------------------------------------------------------------------
// STORE_DEDUP_MAX_CANDIDATES constant
// ---------------------------------------------------------------------------

describe('STORE_DEDUP_MAX_CANDIDATES', () => {
  it('is 200', () => {
    expect(STORE_DEDUP_MAX_CANDIDATES).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// findNearDuplicate tests
// ---------------------------------------------------------------------------

describe('findNearDuplicate', () => {
  it('returns null for empty candidates', () => {
    expect(findNearDuplicate([1, 0, 0], [], 0.85)).toBeNull();
  });

  it('returns null when candidates have no embeddings', () => {
    const candidates = [
      makeCandidate({ id: 'a', embedding: null }),
      makeCandidate({ id: 'b', embedding: null }),
    ];
    expect(findNearDuplicate([1, 0, 0], candidates, 0.85)).toBeNull();
  });

  it('returns null when below threshold', () => {
    const candidates = [
      makeCandidate({ id: 'a', embedding: [0, 1, 0] }), // orthogonal, cosine = 0
    ];
    expect(findNearDuplicate([1, 0, 0], candidates, 0.85)).toBeNull();
  });

  it('returns match when above threshold', () => {
    const candidates = [
      makeCandidate({ id: 'a', embedding: [1, 0, 0] }), // cosine = 1.0
    ];
    const result = findNearDuplicate([1, 0, 0], candidates, 0.85);
    expect(result).not.toBeNull();
    expect(result!.existingFact.id).toBe('a');
    expect(result!.similarity).toBeCloseTo(1.0, 6);
  });

  it('returns highest similarity among multiple matches', () => {
    const candidates = [
      makeCandidate({ id: 'low', embedding: [0.86, Math.sqrt(1 - 0.86 * 0.86), 0] }),
      makeCandidate({ id: 'high', embedding: [0.99, Math.sqrt(1 - 0.99 * 0.99), 0] }),
      makeCandidate({ id: 'mid', embedding: [0.90, Math.sqrt(1 - 0.90 * 0.90), 0] }),
    ];
    const result = findNearDuplicate([1, 0, 0], candidates, 0.85);
    expect(result).not.toBeNull();
    expect(result!.existingFact.id).toBe('high');
  });

  it('matches parallel vectors (cosine = 1.0)', () => {
    const candidates = [
      makeCandidate({ id: 'parallel', embedding: [3, 6, 9] }), // parallel to [1, 2, 3]
    ];
    const result = findNearDuplicate([1, 2, 3], candidates, 0.85);
    expect(result).not.toBeNull();
    expect(result!.similarity).toBeCloseTo(1.0, 6);
  });

  it('returns null for orthogonal vectors', () => {
    const candidates = [
      makeCandidate({ id: 'ortho', embedding: [0, 1, 0] }),
    ];
    expect(findNearDuplicate([1, 0, 0], candidates, 0.85)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// shouldSupersede tests
// ---------------------------------------------------------------------------

describe('shouldSupersede', () => {
  it('returns supersede when new importance is higher', () => {
    const existing = makeCandidate({ id: 'old', importance: 5 });
    expect(shouldSupersede(8, existing)).toBe('supersede');
  });

  it('returns skip when new importance is lower', () => {
    const existing = makeCandidate({ id: 'old', importance: 8 });
    expect(shouldSupersede(3, existing)).toBe('skip');
  });

  it('returns supersede when importance is equal (newer wins)', () => {
    const existing = makeCandidate({ id: 'old', importance: 5 });
    expect(shouldSupersede(5, existing)).toBe('supersede');
  });
});
