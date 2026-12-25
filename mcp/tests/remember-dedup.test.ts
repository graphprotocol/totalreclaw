/**
 * Store-time dedup wiring tests for MCP remember tool.
 *
 * These tests verify that handleRemember() correctly:
 * 1. Searches for near-duplicates via recall()
 * 2. Returns possible_duplicate / already_stored instead of replacing silently
 * 3. Honours force and replaces (single fact and per item in facts[])
 * 4. Calls forget() only for an explicit replaces, after the new fact is stored
 * 5. Pin check on a pinned replaces target
 * 6. Ignores the removed TOTALRECLAW_STORE_DEDUP env flag (v1 always ON)
 *
 * Run with:
 *   npx jest tests/remember-dedup.test.ts --no-cache
 */

export {}; // make this file a module to avoid TS2451 scope collision with other test files

// We need to mock the @totalreclaw/client module before any imports
const mockRecall = jest.fn();
const mockRemember = jest.fn();
const mockForget = jest.fn();

jest.mock('@totalreclaw/client', () => ({
  TotalReclaw: jest.fn(),
}));

function createMockClient(overrides: Record<string, unknown> = {}) {
  return {
    recall: mockRecall,
    remember: mockRemember,
    forget: mockForget,
    isReady: jest.fn().mockReturnValue(true),
    ...overrides,
  };
}

/**
 * Helper: create a RerankedResult-like object matching the shape
 * expected by searchForNearDuplicatesHTTP.
 *
 * @param id          - Fact ID
 * @param text        - Fact text
 * @param vectorScore - Cosine similarity score (0-1)
 * @param importance  - Importance on 0-1 scale (metadata.importance)
 */
function makeResult(id: string, text: string, vectorScore: number, importance: number = 0.5) {
  return {
    fact: {
      id,
      text,
      embedding: [1, 0, 0],
      metadata: { importance, tags: [] },
      decayScore: importance,
      createdAt: new Date(),
    },
    score: vectorScore,
    vectorScore,
    textScore: vectorScore,
    decayAdjustedScore: importance,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  // Default: recall returns no results (no duplicates)
  mockRecall.mockResolvedValue([]);
  mockRemember.mockResolvedValue('new-fact-id');
  mockForget.mockResolvedValue(undefined);
  // Ensure store-time dedup is enabled
  process.env.TOTALRECLAW_STORE_DEDUP = 'true';
});

// ---------------------------------------------------------------------------
// Single-fact (explicit remember) — never replaces silently
// ---------------------------------------------------------------------------

describe('Store-time dedup wiring: single-fact (explicit remember)', () => {
  it('should store normally when no near-duplicates exist', async () => {
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const result = await handleRemember({ client: client }, { fact: 'User likes TypeScript' });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.success).toBe(true);
    expect(parsed.action).toBe('created');
    expect(parsed.was_duplicate).toBe(false);
    expect(mockRecall).toHaveBeenCalledWith('User likes TypeScript', 200);
    expect(mockRemember).toHaveBeenCalled();
    expect(mockForget).not.toHaveBeenCalled();
  });

  it('returns possible_duplicate and writes nothing on a near duplicate (no silent replace)', async () => {
    mockRecall.mockResolvedValue([
      makeResult('old-fact-1', 'User prefers TypeScript', 0.92, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const result = await handleRemember({ client: client }, { fact: 'User likes TypeScript', importance: 7 });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.action).toBe('possible_duplicate');
    expect(parsed.possible_duplicate).toBe(true);
    expect(parsed.stored).toBe(false);
    expect(parsed.existing_fact_id).toBe('old-fact-1');
    expect(parsed.existing_text).toBe('User prefers TypeScript');
    expect(parsed.match).toBe('near_duplicate');
    expect(parsed.similarity).toBe(0.92);
    expect(parsed.pinned).toBe(false);
    expect(parsed.reason).toBe(
      'A similar memory is already stored; its text is in existing_text. ' +
        'If the new text corrects or updates it, call totalreclaw_remember again with replaces="old-fact-1", then tell the user what you replaced. ' +
        'If it is a separate fact, call again with force=true. ' +
        'If it says the same thing, do nothing.',
    );
    expect(mockForget).not.toHaveBeenCalled();
    expect(mockRemember).not.toHaveBeenCalled();
  });

  it('returns already_stored for an exact duplicate, even with force', async () => {
    mockRecall.mockResolvedValue([
      makeResult('same-1', 'User likes TypeScript', 0.99, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    for (const args of [{ fact: 'user likes  typescript' }, { fact: 'user likes  typescript', force: true }]) {
      const parsed = JSON.parse((await handleRemember({ client }, args)).content[0].text);
      expect(parsed.action).toBe('already_stored');
      expect(parsed.already_stored).toBe(true);
      expect(parsed.reason).toBe('This memory is already stored. Nothing was written.');
      expect(parsed.existing_fact_id).toBe('same-1');
    }
    expect(mockRemember).not.toHaveBeenCalled();
  });

  it('force=true keeps both facts on a near duplicate', async () => {
    mockRecall.mockResolvedValue([
      makeResult('old-fact-1', 'User prefers TypeScript', 0.92, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse(
      (await handleRemember({ client }, { fact: 'User likes TypeScript', force: true })).content[0].text,
    );
    expect(parsed.action).toBe('created');
    expect(parsed.was_duplicate).toBe(false);
    expect(mockRemember).toHaveBeenCalledTimes(1);
    expect(mockForget).not.toHaveBeenCalled();
  });

  it('does not inherit importance from a similar fact (nothing is replaced silently)', async () => {
    mockRecall.mockResolvedValue([
      makeResult('unrelated-fact', 'User works at Acme', 0.5, 0.9),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    await handleRemember({ client: client }, { fact: 'User likes TypeScript', importance: 5 });
    expect(mockRemember.mock.calls[0][1].importance).toBe(0.5);
  });

  it('should skip dedup search when vectorScore below threshold (0.85)', async () => {
    // vectorScore 0.70 < 0.85 threshold → not a near-duplicate
    mockRecall.mockResolvedValue([
      makeResult('unrelated-fact', 'User works at Acme', 0.70, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const result = await handleRemember({ client: client }, { fact: 'User likes TypeScript' });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.action).toBe('created');
    expect(parsed.was_duplicate).toBe(false);
    expect(mockForget).not.toHaveBeenCalled();
  });

  it('works when recall gives no embeddings (reranker vectorScore is the test)', async () => {
    const r = makeResult('old-fact-1', 'User prefers TypeScript', 0.9, 0.5);
    (r.fact as { embedding: number[] }).embedding = [];
    mockRecall.mockResolvedValue([r]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse((await handleRemember({ client }, { fact: 'User likes TypeScript' })).content[0].text);
    expect(parsed.action).toBe('possible_duplicate');
    expect(parsed.match).toBe('near_duplicate');
  });
});

// ---------------------------------------------------------------------------
// replaces (HTTP mode)
// ---------------------------------------------------------------------------

describe('HTTP mode: replaces', () => {
  it('stores the new fact and forgets the old one, even when the new fact is a near duplicate of it', async () => {
    mockRecall.mockResolvedValue([
      makeResult('old-fact-1', 'User lives in Lisbon', 0.93, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse(
      (await handleRemember({ client }, { fact: 'User lives in Porto', replaces: 'old-fact-1' })).content[0].text,
    );
    expect(parsed.action).toBe('replaced');
    expect(parsed.replaced_fact_id).toBe('old-fact-1');
    expect(parsed.fact_id).toBe('new-fact-id');
    expect(mockRemember).toHaveBeenCalledTimes(1);
    expect(mockForget).toHaveBeenCalledWith('old-fact-1');
    // Order: store first, then forget.
    expect(mockRemember.mock.invocationCallOrder[0]).toBeLessThan(mockForget.mock.invocationCallOrder[0]);
  });

  it('still gates against other near duplicates', async () => {
    mockRecall.mockResolvedValue([
      makeResult('old-fact-1', 'User lives in Lisbon', 0.6, 0.5),
      makeResult('other-1', 'User resides in Porto', 0.95, 0.5),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse(
      (await handleRemember({ client }, { fact: 'User lives in Porto', replaces: 'old-fact-1' })).content[0].text,
    );
    expect(parsed.action).toBe('possible_duplicate');
    expect(parsed.existing_fact_id).toBe('other-1');
    expect(mockRemember).not.toHaveBeenCalled();
    expect(mockForget).not.toHaveBeenCalled();
  });

  it('refuses an unknown id and writes nothing', async () => {
    mockRecall.mockResolvedValue([makeResult('old-fact-1', 'User lives in Lisbon', 0.9, 0.5)]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse(
      (await handleRemember({ client }, { fact: 'User lives in Porto', replaces: 'nope' })).content[0].text,
    );
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain('not among the memories closest to this text');
    expect(mockRemember).not.toHaveBeenCalled();
    expect(mockForget).not.toHaveBeenCalled();
  });

  it('asks for confirmation when the named memory is pinned, and proceeds with the token', async () => {
    jest.useFakeTimers();
    try {
      const pinned = makeResult('pin-1', 'User lives in Lisbon', 0.9, 0.9);
      (pinned.fact.metadata as { tags: string[] }).tags = ['pinned'];
      mockRecall.mockResolvedValue([pinned]);
      const client = createMockClient();
      const { handleRemember } = require('../src/tools/remember');

      const first = JSON.parse(
        (await handleRemember({ client }, { fact: 'User lives in Porto', replaces: 'pin-1' })).content[0].text,
      );
      expect(first.action).toBe('confirmation_required');
      expect(first.confirmation_required).toBe('pinned_replace');
      expect(typeof first.confirm_token).toBe('string');
      expect(first.next_step).toContain('totalreclaw_remember');
      expect(mockRemember).not.toHaveBeenCalled();

      // A token issued for text A is refused for text B.
      jest.advanceTimersByTime(6000);
      const wrongText = JSON.parse(
        (await handleRemember({ client }, {
          fact: 'User lives in Madrid', replaces: 'pin-1', confirm_token: first.confirm_token,
        })).content[0].text,
      );
      expect(wrongText.action).toBe('confirmation_required');
      expect(mockForget).not.toHaveBeenCalled();
      jest.advanceTimersByTime(6000);
      const second = JSON.parse(
        (await handleRemember({ client }, {
          fact: 'User lives in Porto', replaces: 'pin-1', confirm_token: first.confirm_token,
        })).content[0].text,
      );
      expect(second.action).toBe('replaced');
      expect(mockForget).toHaveBeenCalledWith('pin-1');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a pinned near duplicate is reported as pinned and never replaced', async () => {
    const pinned = makeResult('pin-1', 'User lives in Lisbon', 0.93, 0.9);
    (pinned.fact.metadata as { tags: string[] }).tags = ['pinned'];
    mockRecall.mockResolvedValue([pinned]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse((await handleRemember({ client }, { fact: 'User lives in Porto' })).content[0].text);
    expect(parsed.action).toBe('possible_duplicate');
    expect(parsed.pinned).toBe(true);
    expect(parsed.reason).toContain('pinned');
    expect(mockForget).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Batch mode — same outcomes per fact
// ---------------------------------------------------------------------------

describe('Store-time gate wiring: batch mode (host facts[])', () => {
  it('no longer supersedes or skips by importance: a near duplicate is a possible_duplicate', async () => {
    mockRecall.mockResolvedValue([
      makeResult('existing-1', 'User prefers TypeScript', 0.90, 0.3),
    ]);
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse((await handleRemember({ client }, {
      facts: [{ text: 'User strongly prefers TypeScript', importance: 8 }],
    })).content[0].text);

    expect(parsed.possible_duplicates).toBe(1);
    expect(parsed.dedup_superseded).toBe(0);
    expect(parsed.created).toBe(0);
    expect(parsed.skipped).toBe(1);
    expect(parsed.results[0].action).toBe('possible_duplicate');
    expect(mockForget).not.toHaveBeenCalled();
    expect(mockRemember).not.toHaveBeenCalled();
  });

  it('per-fact force and replaces, with already_stored counted separately', async () => {
    mockRecall.mockImplementation(async (query: string) => {
      if (query === 'User likes TypeScript') return [makeResult('a', 'User likes TypeScript', 0.99, 0.5)];
      if (query === 'User lives in Porto') return [makeResult('b', 'User lives in Lisbon', 0.9, 0.5)];
      return [makeResult('a', 'User likes TypeScript', 0.9, 0.5)];
    });
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const parsed = JSON.parse((await handleRemember({ client }, {
      facts: [
        { text: 'User likes TypeScript' },
        { text: 'User lives in Porto', replaces: 'b' },
        { text: 'User enjoys Rust', force: true },
      ],
    })).content[0].text);

    expect(parsed.dedup_skipped).toBe(1);
    expect(parsed.replaced).toBe(1);
    expect(parsed.created).toBe(2);
    expect(parsed.results.map((r: { action: string }) => r.action)).toEqual(['already_stored', 'replaced', 'created']);
    expect(mockForget).toHaveBeenCalledWith('b');
  });
});

// ---------------------------------------------------------------------------
// v1 env var cleanup: TOTALRECLAW_STORE_DEDUP was removed. Store-time dedup
// is always on. Setting the env var has no effect.
// ---------------------------------------------------------------------------

describe('Store-time dedup: TOTALRECLAW_STORE_DEDUP removed in v1', () => {
  it('runs dedup search even when TOTALRECLAW_STORE_DEDUP=false', async () => {
    const saved = process.env.TOTALRECLAW_STORE_DEDUP;
    process.env.TOTALRECLAW_STORE_DEDUP = 'false';
    try {
      jest.resetModules();
      jest.mock('@totalreclaw/client', () => ({
        TotalReclaw: jest.fn(),
      }));

      const { handleRemember } = require('../src/tools/remember');

      const client = createMockClient();
      const result = await handleRemember({ client: client }, { fact: 'Test fact' });
      const parsed = JSON.parse(result.content[0].text);

      expect(parsed.action).toBe('created');
      // STORE_DEDUP env var is ignored — recall IS still called for dedup.
      expect(mockRecall).toHaveBeenCalled();
    } finally {
      if (saved === undefined) delete process.env.TOTALRECLAW_STORE_DEDUP;
      else process.env.TOTALRECLAW_STORE_DEDUP = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// Error handling — fail-open: dedup errors don't prevent storing
// ---------------------------------------------------------------------------

describe('Store-time dedup: error handling (fail-open)', () => {
  it('should store fact even when recall throws (fail-open)', async () => {
    mockRecall.mockRejectedValue(new Error('Network error'));
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const result = await handleRemember({ client: client }, { fact: 'Important fact' });
    const parsed = JSON.parse(result.content[0].text);

    // Should still succeed — dedup failure doesn't prevent storing
    expect(parsed.success).toBe(true);
    expect(parsed.action).toBe('created');
    expect(mockRemember).toHaveBeenCalled();
  });

  it('keeps the new fact when forget throws during replaces, and says the old one remains', async () => {
    mockRecall.mockResolvedValue([
      makeResult('old-1', 'Old fact', 0.90, 0.5),
    ]);
    mockForget.mockRejectedValue(new Error('Delete failed'));
    const client = createMockClient();
    const { handleRemember } = require('../src/tools/remember');

    const result = await handleRemember({ client: client }, { fact: 'New fact', replaces: 'old-1' });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.success).toBe(true);
    expect(parsed.action).toBe('created');
    expect(mockRemember).toHaveBeenCalled();
    expect(parsed.error).toContain('old-1');
  });
});
