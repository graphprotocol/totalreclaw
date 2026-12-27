/**
 * Trajectory poller: window retention (internal #604 / #553 / #781).
 *
 * One rule: the stored offset moves only when an extraction attempt consumed
 * the window (success or a genuine zero-facts answer) or the window was
 * finally given up on. Deferral (below the turn threshold, or the per-poll
 * cap) and extraction failures (an LLM outage) keep the offset.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  OUTAGE_MAX_RETRIES,
  outageBackoffMs,
  FactsNotStoredError,
  HELD_MAX_MS,
  PERSIST_MAX_REFUSALS,
  QUOTA_WAIT_MS,
  UNCONFIRMED_WAIT_MS,
  startTrajectoryPoller,
  type ExtractedFactLike,
  type TrajectoryPollerDeps,
} from '../src/trajectory-poller.js';

import { LLMTruncatedError, LLMUpstreamOutageError, NoAnswerError } from '../src/extraction/llm-client.js';

type Msg = { role: 'user' | 'assistant'; content: string };

const OUTAGE = (): Error =>
  new LLMUpstreamOutageError('LLM upstream outage after 3 attempts: LLM API 429: {"code":"1302"}', 3, 429);

let TMP: string;
beforeEach(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-poller-outage-'));
});
afterEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function sessionsDir(home: string): string {
  const d = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'sessions.json'), '{}');
  return d;
}

function appendTurns(file: string, from: number, to: number, tag = ''): void {
  const lines: string[] = [];
  for (let i = from; i <= to; i++) {
    lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: `${tag}user ${i}` } }));
    lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: [`${tag}assistant ${i}`] } }));
  }
  fs.appendFileSync(file, lines.join('\n') + '\n');
}

function writeFile(home: string, sid: string, turns: number, tag = ''): string {
  const file = path.join(sessionsDir(home), `${sid}.trajectory.jsonl`);
  fs.writeFileSync(file, '');
  appendTurns(file, 1, turns, tag);
  markAtBeginning(home, file);
  return file;
}

/** A chat that the reader already knows: without a mark it would start at its end. */
function markAtBeginning(home: string, file: string): void {
  presetState(path.join(home, '.totalreclaw', 'extract-state.json'), { [file]: { offset: 0, turnsAccum: 0 } });
}

interface Run {
  home: string;
  stateFile: string;
  warns: string[];
  calls: Array<{ messages: Msg[]; mode: string }>;
  persisted: number;
  /** The fact texts of every call to persist. */
  writes: string[][];
  persistImpl?: (facts: ExtractedFactLike[]) => void;
  /** The gate of the server: no model, or a refused one. */
  gate?: Pick<TrajectoryPollerDeps, 'hasModel' | 'reopenModel' | 'isSwitchedOff' | 'isRefused'>;
  errors: string[];
  /** The ids looked up, and what the vault says. */
  lookups: string[];
  isStored: (id: string) => Promise<boolean>;
  extractor: (messages: Msg[], mode: string) => Promise<ExtractedFactLike[]>;
}

/** `between` gets the marks that the poller holds in memory. */
type Poll = (concurrent?: number, rounds?: number, between?: (marks: Marks) => void) => Promise<void>;
type Marks = Record<string, any>;

function setup(interval = 2): Run & { poll: Poll } {
  const home = TMP;
  const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  const run: Run = {
    home,
    stateFile,
    warns: [],
    calls: [],
    persisted: 0,
    writes: [],
    errors: [],
    lookups: [],
    isStored: async () => false,
    extractor: async () => [{ text: 'a fact', importance: 0.8 }],
  };
  // One call is one poller: `rounds` polls of it share what it holds in memory.
  const poll: Poll = async (concurrent = 1, rounds = 1, between) => {
    const origHomedir = os.homedir;
    (os as unknown as { homedir: () => string }).homedir = () => home;
    try {
      const deps: TrajectoryPollerDeps = {
        logger: { info: () => {}, warn: (m: string) => { run.warns.push(m); }, error: (m: string) => { run.errors.push(m); } },
        ensureInitialized: async () => {},
        isPairingPending: () => false,
        isImportActive: () => false,
        ...run.gate,
        getExtractInterval: () => interval,
        getMaxFactsPerExtraction: () => 10,
        isDedupEnabled: () => false,
        getDedupCandidates: async () => [],
        runExtraction: async (messages, mode) => {
          run.calls.push({ messages: messages as Msg[], mode: mode as string });
          return run.extractor(messages as Msg[], mode as string);
        },
        filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
        isStored: async (id) => {
          run.lookups.push(id);
          return run.isStored(id);
        },
        persistFacts: async (facts) => {
          run.writes.push(facts.map((f) => f.text));
          run.persistImpl?.(facts);
          run.persisted += facts.length;
          return facts.length;
        },
      };
      const h = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
      try {
        for (let i = 0; i < rounds; i++) {
          if (i > 0) between?.(h.marks()!);
          await Promise.all(Array.from({ length: concurrent }, () => h.pollOnce()));
        }
      } finally {
        h.stop();
      }
    } finally {
      (os as unknown as { homedir: () => string }).homedir = origHomedir;
    }
  };
  return Object.assign(run, { poll });
}

const readState = (stateFile: string): Record<string, Record<string, number>> =>
  JSON.parse(fs.readFileSync(stateFile, 'utf-8'));

function presetState(stateFile: string, entries: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const before = fs.existsSync(stateFile) ? readState(stateFile) : {};
  fs.writeFileSync(stateFile, JSON.stringify({ ...before, ...entries }));
  // The group rule has run here before: a chat already there is not from before it.
  fs.writeFileSync(path.join(path.dirname(stateFile), 'groups-marks.json'), JSON.stringify({ marks: {}, gateSince: 0 }));
}

describe('a chat the provider refuses', () => {
  it('goes behind the others, so they are still read', async () => {
    const r = setup();
    writeFile(r.home, 'a', 2, 'refused ');
    writeFile(r.home, 'b', 2, 'b ');
    writeFile(r.home, 'c', 2, 'c ');
    const read: string[] = [];
    r.extractor = async (messages) => {
      const tag = messages[0].content.split(' ')[0];
      read.push(tag);
      if (tag === 'refused') throw new NoAnswerError('model_refused', 403);
      return [];
    };
    await r.poll(1, 6);
    expect(read).toContain('b');
    expect(read).toContain('c');
    // Still kept and tried again, after the others.
    expect(read.filter((tag) => tag === 'refused').length).toBeGreaterThan(1);
    const state = readState(r.stateFile);
    expect(state[path.join(sessionsDir(r.home), 'a.trajectory.jsonl')]?.offset ?? 0).toBe(0);
  });
});

describe('with the gate of the server', () => {
  it.each([
    [403, true],
    [401, false],
  ])('HTTP %i for one chat, after another was answered: counted as a try = %s', async (status, counted) => {
    const r = setup();
    const a = writeFile(r.home, 'a', 2, 'refused ');
    const b = writeFile(r.home, 'b', 2, 'b ');
    writeFile(r.home, 'c', 2, 'c ');
    let closed = false;
    r.gate = { hasModel: () => !closed, reopenModel: () => { closed = false; } };
    const read: string[] = [];
    r.extractor = async (messages) => {
      const tag = messages[0].content.split(' ')[0];
      read.push(tag);
      if (tag === 'refused') {
        closed = true;
        throw new NoAnswerError('model_refused', status);
      }
      return [];
    };
    let round = 0;
    await r.poll(1, 6, () => {
      round++;
      if (round === 2) closed = false; // the pause is over
      if (round === 5) appendTurns(b, 3, 4, 'b ');
    });
    // Nothing is read during the pause; then the others come first.
    expect(read.slice(0, 4)).toEqual(['refused', 'b', 'c', 'refused']);
    expect(read.slice(4)).toEqual(counted ? ['b'] : []);
    expect(closed).toBe(!counted);
    expect(readState(r.stateFile)[a]?.failures ?? 0).toBe(counted ? 1 : 0);
  });

  it.each([
    ['while the server runs', false],
    ['over a restart', true],
  ])('what is said while capture is switched off is never read, %s', async (_, restart) => {
    const r = setup(1);
    const tick = () => {
      const t = Date.now();
      while (Date.now() < t + 3);
    };
    const say = (file: string, text: string) => {
      tick();
      const ts = new Date().toISOString();
      const sessionKey = 'agent:main:telegram:direct:1';
      fs.appendFileSync(
        file,
        JSON.stringify({ ts, sessionKey, type: 'prompt.submitted', data: { prompt: text } }) + '\n' +
          JSON.stringify({ ts, sessionKey, type: 'model.completed', data: { assistantTexts: ['ok'] } }) + '\n',
      );
      tick();
    };
    const a = writeFile(r.home, 'a', 0);
    let off = false;
    r.gate = { isSwitchedOff: () => off, hasModel: () => !off };
    r.extractor = async () => [];
    const b = path.join(sessionsDir(r.home), 'b.trajectory.jsonl');
    const steps = [
      () => { off = true; say(a, 'off 1'); say(b, 'off new chat'); },
      () => { say(a, 'off 2'); off = false; },
      () => { say(a, 'after'); },
    ];
    say(a, 'before');
    if (restart) {
      await r.poll();
      for (const step of steps) {
        step();
        await r.poll();
      }
    } else {
      let i = 0;
      await r.poll(1, 4, () => steps[i++]());
    }
    const read = r.calls.flatMap((c) => c.messages.map((m) => m.content));
    expect(read).toContain('before');
    expect(read).toContain('after');
    expect(read.filter((text) => text.startsWith('off'))).toEqual([]);
  });

  it('what is said after capture is on again is read, also when the poll gets no further for a while', async () => {
    const r = setup(1);
    const tick = () => {
      const t = Date.now();
      while (Date.now() < t + 3);
    };
    const say = (file: string, text: string) => {
      tick();
      const ts = new Date().toISOString();
      const sessionKey = 'agent:main:telegram:direct:1';
      fs.appendFileSync(
        file,
        JSON.stringify({ ts, sessionKey, type: 'prompt.submitted', data: { prompt: text } }) + '\n' +
          JSON.stringify({ ts, sessionKey, type: 'model.completed', data: { assistantTexts: ['ok'] } }) + '\n',
      );
      tick();
    };
    const a = writeFile(r.home, 'a', 0);
    const b = path.join(sessionsDir(r.home), 'b.trajectory.jsonl');
    let off = false;
    let refused = false;
    const c = path.join(sessionsDir(r.home), 'c.trajectory.jsonl');
    r.gate = { isSwitchedOff: () => off, hasModel: () => !off, isRefused: () => refused };
    r.extractor = async () => [];
    const steps = [
      () => { off = true; say(a, 'off'); say(c, 'off, new chat'); },
      () => { off = false; refused = true; },
      () => { say(a, 'after'); say(b, 'after, new chat'); say(c, 'after, chat from then'); refused = false; },
      () => {},
    ];
    let i = 0;
    await r.poll(1, 7, () => steps[i++]?.());
    const read = r.calls.flatMap((c) => c.messages.map((m) => m.content));
    expect(read).toEqual(expect.arrayContaining(['after', 'after, new chat', 'after, chat from then']));
    expect(read.filter((text) => text.startsWith('off'))).toEqual([]);
  });

  it('a switch-off during a slow write keeps what is said then from that poll', async () => {
    const r = setup(1);
    const say = (name: string, text: string) => {
      const ts = new Date().toISOString();
      const sessionKey = 'agent:main:telegram:direct:1';
      fs.appendFileSync(
        path.join(sessionsDir(r.home), `${name}.trajectory.jsonl`),
        JSON.stringify({ ts, sessionKey, type: 'prompt.submitted', data: { prompt: text } }) + '\n' +
          JSON.stringify({ ts, sessionKey, type: 'model.completed', data: { assistantTexts: ['ok'] } }) + '\n',
      );
    };
    const others = ['b', 'c', 'd', 'e'];
    for (const name of ['a', ...others]) writeFile(r.home, name, 0);
    say('a', 'first');
    let off = false;
    let sends = 0;
    r.gate = { isSwitchedOff: () => off, hasModel: () => !off };
    r.persistImpl = (facts) => {
      if (++sends === 1) throw new FactsNotStoredError(facts, { why: 'quota' });
      off = true;
      for (const name of others) say(name, 'off');
    };
    let at = Date.now();
    const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
    try {
      await r.poll(1, 2, () => { at += 7 * 60 * 60_000; });
    } finally {
      now.mockRestore();
    }
    expect(sends).toBe(2);
    expect(r.calls.flatMap((c) => c.messages.map((m) => m.content))).not.toContain('off');
  });

  it('facts that wait for their write are still written while the gate is closed', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const r = setup();
      const a = writeFile(r.home, 'a', 2);
      let closed = false;
      r.gate = { hasModel: () => !closed };
      let fail = true;
      r.persistImpl = () => {
        if (fail) throw new Error('relay down');
      };
      await r.poll(1, 2, () => {
        closed = true;
        fail = false;
        writeFile(r.home, 'later', 2);
        now += 31 * 60 * 1000;
      });
      expect(r.writes).toHaveLength(2);
      expect(r.calls).toHaveLength(1);
      expect(readState(r.stateFile)[a].offset).toBe(fs.statSync(a).size);
    } finally {
      clock.mockRestore();
    }
  });

  it('facts whose write fails for 24 hours are given up while the gate is closed', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const r = setup();
      const a = writeFile(r.home, 'a', 2);
      let closed = false;
      r.gate = { hasModel: () => !closed };
      r.persistImpl = () => {
        throw new Error('relay down');
      };
      let round = 0;
      await r.poll(1, 4, () => {
        round++;
        closed = true;
        now += round === 1 ? 31 * 60 * 1000 : 25 * 60 * 60 * 1000;
      });
      // Tried again without a model, then given up: nothing more is held.
      expect(r.writes).toHaveLength(2);
      expect(r.warns.join('\n')).toContain('gave up on 1 waiting facts (after 24 hours)');
      expect(readState(r.stateFile)[a].offset).toBe(fs.statSync(a).size);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('outage retry', () => {
  it('keeps the offset and schedules a retry when extraction throws', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => { throw OUTAGE(); };
    const before = Date.now();
    await r.poll();
    expect(r.persisted).toBe(0);
    const e = readState(r.stateFile)[file];
    expect(e.offset).toBe(0);
    expect(e.turnsAccum).toBe(0);
    expect(e.outageRetries).toBe(1);
    expect(e.retryAt).toBeGreaterThan(before);
    expect(e.retryAt).toBeLessThanOrEqual(Date.now() + 121_000);
    expect(r.warns.some((w) => w.includes('(LLMUpstreamOutageError, attempt 1);'))).toBe(true);
  });

  it('does not retry before retryAt', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    const preset = { offset: 0, turnsAccum: 0, outageRetries: 1, retryAt: Date.now() + 60_000 };
    presetState(r.stateFile, { [file]: preset });
    await r.poll();
    expect(r.calls.length).toBe(0);
    expect(readState(r.stateFile)[file]).toEqual(preset);
  });

  it('retries the whole window in full mode after the backoff, then advances', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, { [file]: { offset: 0, turnsAccum: 0, outageRetries: 1, retryAt: 1 } });
    appendTurns(file, 3, 3);
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(r.calls[0].mode).toBe('full');
    const contents = r.calls[0].messages.map((m) => m.content);
    expect(contents).toContain('user 1');
    expect(contents).toContain('user 3');
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('zero facts still advances the offset', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => [];
    await r.poll();
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('keeps an outage of less than 24 hours, also after many tries (#1061)', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, {
      [file]: { offset: 0, turnsAccum: 0, outageRetries: 20, outageSince: Date.now() - 23 * 3_600_000, retryAt: 1 },
    });
    r.extractor = async () => { throw OUTAGE(); };
    await r.poll();
    expect(readState(r.stateFile)[file]).toMatchObject({ offset: 0, outageRetries: 21 });
    expect(r.warns.some((w) => w.includes('giving up'))).toBe(false);
  });

  it('gives up after 24 hours of outage and advances', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, {
      [file]: { offset: 0, turnsAccum: 0, outageRetries: 50, outageSince: Date.now() - HELD_MAX_MS, retryAt: 1 },
    });
    r.extractor = async () => { throw OUTAGE(); };
    await r.poll();
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
    expect(r.warns.filter((w) => w.includes('giving up'))).toHaveLength(1);
  });

  it('gives up after OUTAGE_MAX_RETRIES failed calls that are not an outage', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, {
      [file]: { offset: 0, turnsAccum: 0, failures: OUTAGE_MAX_RETRIES - 1, retryAt: 1 },
    });
    r.extractor = async () => { throw new Error('boom'); };
    await r.poll();
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
    expect(r.warns.some((w) => w.includes('giving up'))).toBe(true);
  });

  it('a waiting window is not advanced when the per-poll cap defers it', async () => {
    const r = setup();
    const a = writeFile(r.home, 'a', 2, 'A ');
    const b = writeFile(r.home, 'b', 2, 'B ');
    presetState(r.stateFile, { [a]: { offset: 0, turnsAccum: 0, outageRetries: 1, retryAt: 1 } });
    await r.poll();
    expect(r.calls.length).toBe(1);
    const st = readState(r.stateFile);
    const extractedA = r.calls[0].messages[0].content.startsWith('A ');
    if (!extractedA) {
      expect(st[a].offset).toBe(0);
      expect(st[a].outageRetries).toBe(1);
    } else {
      expect(st[b].offset).toBe(0);
    }
  });

  it('a write that fails again and again pays for one extraction', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { throw new Error('relay down'); };
    const due = (marks: Marks) => { marks[file].retryAt = 1; };
    await r.poll(1, 4, due);
    expect(r.writes.length).toBe(4);
    expect(r.calls.length).toBe(1);
    expect(readState(r.stateFile)[file]).toMatchObject({ offset: 0, persistRetries: 4 });
  });

  it('a spent allowance waits 6 hours, and says so once per wait', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { throw new FactsNotStoredError([{ text: 'a fact', importance: 0.8 }], { why: 'quota' }); };
    const before = Date.now();
    await r.poll(1, 5);
    expect(r.writes.length).toBe(1);
    expect(r.calls.length).toBe(1);
    expect(readState(r.stateFile)[file].retryAt).toBeGreaterThanOrEqual(before + QUOTA_WAIT_MS);
    expect(r.warns.filter((w) => w.includes('monthly write limit'))).toHaveLength(1);
  });

  it('a window with facts still to write is not dropped as stale', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { if (r.writes.length === 1) throw new Error('relay down'); };
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    await r.poll(1, 2, (marks) => {
      fs.utimesSync(file, old, old);
      marks[file].retryAt = 1;
    });
    expect(r.writes.length).toBe(2);
    expect(readState(r.stateFile)[file].offset).toBeGreaterThan(0);
  });

  // Makes a held window due, then polls again in the same poller.
  const again = (file: string) => (marks: Marks) => {
    if (marks[file].retryAt) marks[file].retryAt = 1;
  };

  it('writes that are refused are given up after 10, with one error', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why: 'refused' }); };
    await r.poll(1, PERSIST_MAX_REFUSALS + 3, again(file));
    expect(PERSIST_MAX_REFUSALS).toBe(10);
    expect(r.writes.length).toBe(10);
    expect(r.calls.length).toBe(1);
    expect(r.errors).toEqual([expect.stringContaining('refused 10 times; giving up on 1 facts')]);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it.each(['quota', 'busy', 'other'] as const)('a write not made (%s) is not given up for its tries', async (why) => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why, retryAfterS: 60 }); };
    await r.poll(1, PERSIST_MAX_REFUSALS + 3, again(file));
    expect(r.writes.length).toBe(PERSIST_MAX_REFUSALS + 3);
    expect(r.errors).toEqual([]);
    expect(readState(r.stateFile)[file].offset).toBe(0);
  });

  it('a write refused as too old is never given up, also after a day', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why: 'too_old' }); };
    await r.poll(1, PERSIST_MAX_REFUSALS + 3, again(file));
    const marks = readState(r.stateFile);
    expect(marks[file].persistRetries).toBe(0);
    // A day later, after a restart: the facts are not held any more.
    (marks[file].waiting as unknown as { since: number }).since = 1;
    marks[file].retryAt = 1;
    fs.writeFileSync(r.stateFile, JSON.stringify(marks));
    await r.poll();
    expect(r.errors).toEqual([]);
    expect(readState(r.stateFile)[file].offset).toBe(0);
  });

  it('facts waiting for the update are still sent in a chat quiet for eight days', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why: 'too_old' }); };
    await r.poll();
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(file, old, old);
    const marks = readState(r.stateFile);
    marks[file].retryAt = 1;
    fs.writeFileSync(r.stateFile, JSON.stringify(marks));
    const sent = r.writes.length;
    r.persistImpl = () => {};
    await r.poll();
    expect(r.writes.length).toBeGreaterThan(sent);
    expect(readState(r.stateFile)[file].offset).toBe(fs.statSync(file).size);
  });

  it('one write the service cannot take does not drop the other facts', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => ['one', 'two', 'three'].map((text) => ({ text, importance: 0.8 }));
    const stored: string[] = [];
    r.persistImpl = (facts) => {
      if (facts.some((f) => f.text === 'two')) throw new FactsNotStoredError(facts, { why: 'rejected' });
      stored.push(...facts.map((f) => f.text as string));
    };
    await r.poll();
    expect(stored).toEqual(['one', 'three']);
    expect(r.errors).toEqual([expect.stringContaining('1 facts dropped')]);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('a window that was partly settled stays so when a single write then fails', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => ['two', 'three'].map((text) => ({ text, importance: 0.8 }));
    r.persistImpl = (facts) => {
      if (r.writes.length === 1) {
        throw new FactsNotStoredError(facts, { why: 'rejected' }, new Map(), true);
      }
      throw new FactsNotStoredError(facts, { why: facts[0].text === 'two' ? 'rejected' : 'quota' });
    };
    await r.poll();
    expect(readState(r.stateFile)[file].waiting).toMatchObject({ count: 2, partly: true });
  });

  it('a service that takes no write loses nothing: nothing is read for an hour, and no try is counted', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => ['one', 'two', 'three'].map((text) => ({ text, importance: 0.8 }));
    let down = true;
    r.persistImpl = (facts) => {
      if (down) throw new FactsNotStoredError(facts, { why: 'rejected' });
    };
    let now: jest.SpyInstance | undefined;
    let before: Record<string, any> = {};
    let writes = 0;
    try {
      // One run of the program: a second poll at once, a third after the hour.
      await r.poll(1, 3, (marks) => {
        if (writes === 0) {
          writes = r.writes.length;
          before = structuredClone(marks[file]);
          return;
        }
        expect(r.writes).toHaveLength(writes);
        down = false;
        const at = Date.now() + 61 * 60_000;
        now = jest.spyOn(Date, 'now').mockReturnValue(at);
      });
    } finally {
      now?.mockRestore();
    }
    expect(before).toMatchObject({ offset: 0, persistRetries: 0, waiting: { count: 3 } });
    expect(before.persistRefusals).toBeUndefined();
    expect(r.errors).toEqual([]);
    expect(r.writes[writes]).toHaveLength(3);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('two facts the service cannot take do not keep a good one waiting past the hour', async () => {
    const r = setup();
    writeFile(r.home, 's1', 2);
    r.extractor = async () => ['bad 1', 'bad 2', 'good'].map((text) => ({ text, importance: 0.8 }));
    const stored: string[] = [];
    r.persistImpl = (facts) => {
      const texts = facts.map((f) => f.text as string);
      if (texts.some((t) => t.startsWith('bad'))) throw new FactsNotStoredError(facts, { why: 'rejected' });
      stored.push(...texts);
    };
    let now: jest.SpyInstance | undefined;
    try {
      await r.poll(1, 2, () => {
        const at = Date.now() + 61 * 60_000;
        now = jest.spyOn(Date, 'now').mockReturnValue(at);
      });
    } finally {
      now?.mockRestore();
    }
    expect(stored).toEqual(['good']);
    // Something got through, so the two are refused for what they hold: set aside, no second hour.
    expect(r.errors).toEqual([expect.stringContaining('2 facts dropped')]);
    expect(Object.values(readState(r.stateFile))[0].waiting).toBeUndefined();
  });

  it('two facts that can never be sent stop reading once, not every hour, when other writes pass', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async (messages) => (messages[0]!.content.includes('s2') ? ['fine'] : ['bad 1', 'bad 2'])
      .map((text) => ({ text, importance: 0.8 }));
    r.persistImpl = (facts) => {
      if (facts.some((f) => (f.text as string).startsWith('bad'))) throw new FactsNotStoredError(facts, { why: 'rejected' });
    };
    let at = Date.now();
    const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
    let round = 0;
    try {
      await r.poll(1, 3, () => {
        // Another chat is stored in the first hour after; then the two are tried again.
        at += 61 * 60_000;
        if (++round === 1) writeFile(r.home, 's2', 2, 's2 ');
      });
    } finally {
      now.mockRestore();
    }
    expect(r.errors).toEqual([expect.stringContaining('2 facts dropped')]);
    expect(readState(r.stateFile)[file].waiting).toBeUndefined();
  });

  it.each([
    ['refused again, it is dropped', false],
    ['taken then, it is stored', true],
  ])('a fact refused alone waits until another write passes: %s', async (_name, taken) => {
    const r = setup();
    writeFile(r.home, 's1', 2);
    r.extractor = async (messages) => [{ text: messages[0]!.content.includes('s2') ? 'fine' : 'bad', importance: 0.8 }];
    const stored: string[] = [];
    let refuse = true;
    r.persistImpl = (facts) => {
      if (refuse && facts.some((f) => f.text === 'bad')) throw new FactsNotStoredError(facts, { why: 'rejected' });
      stored.push(...facts.map((f) => f.text as string));
    };
    let at = Date.now();
    const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
    let round = 0;
    const dropped: number[] = [];
    try {
      await r.poll(1, 4, () => {
        // Hours apart: nothing is dropped and the reader goes on.
        at += 3 * 60 * 60_000;
        dropped.push(r.errors.length);
        if (++round === 1) {
          writeFile(r.home, 's2', 2, 's2 ');
          refuse = !taken;
        }
      });
    } finally {
      now.mockRestore();
    }
    expect(dropped[0]).toBe(0);
    expect(stored).toEqual(taken ? ['fine', 'bad'] : ['fine']);
    expect(r.errors).toEqual(taken ? [] : [expect.stringContaining('1 facts dropped')]);
    expect(r.writes.filter((w) => w.includes('bad' as never))).toHaveLength(2);
  });

  describe('a fact that waited for another write and is then not stored', () => {
    /** 'bad' is refused alone, 'fine' passes, then 'bad' gets `again` once. */
    const run = async (again: (facts: ExtractedFactLike[]) => Error, stored: boolean, hours: number[]) => {
      const r = setup();
      writeFile(r.home, 's1', 2);
      r.extractor = async (messages) => [{ text: messages[0]!.content.includes('s2') ? 'fine' : 'bad', importance: 0.8 }];
      let sends = 0;
      r.persistImpl = (facts) => {
        if (facts[0]!.text !== 'bad') return;
        if (++sends === 1) throw new FactsNotStoredError(facts, { why: 'rejected' });
        if (sends === 2) throw again(facts);
      };
      r.isStored = async () => stored;
      let at = Date.now();
      const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
      let round = 0;
      const seen: number[] = [];
      try {
        await r.poll(1, 3 + hours.length, () => {
          seen.push(sends);
          if (++round === 1) {
            at += 1000;
            writeFile(r.home, 's2', 2, 's2 ');
          }
          if (round > 2) at += hours[round - 3]! * 60 * 60_000;
        });
      } finally {
        now.mockRestore();
      }
      return { r, sends: () => sends, seen };
    };

    it.each([
      ['not sooner', [1, 1, 1], 2],
      ['then sent again', [1, 6, 1], 3],
    ])('waits 6 hours after a spent allowance: %s', async (_name, hours, expected) => {
      const { sends } = await run((facts) => new FactsNotStoredError(facts, { why: 'quota' }), false, hours);
      expect(sends()).toBe(expected);
    });

    it('is looked up, and not sent again, after no clear answer', async () => {
      const unclear = (facts: ExtractedFactLike[]) =>
        new FactsNotStoredError(facts, { why: 'other' }, new Map([[facts[0]!, 'id-1']]));
      const { r, sends } = await run(unclear, true, [0.1, 1, 1]);
      expect(sends()).toBe(2);
      expect(r.lookups).toEqual(['id-1']);
    });

    it('is dropped after 24 hours, with a line', async () => {
      const { r, sends } = await run((facts) => new FactsNotStoredError(facts, { why: 'quota' }), false, [25, 1]);
      expect(sends()).toBe(2);
      expect(r.errors).toEqual([expect.stringContaining('after 24 hours')]);
    });
  });

  it('after a write that passed, two in a row are set aside and the rest waits', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => ['good', 'bad 1', 'bad 2', 'last'].map((text) => ({ text, importance: 0.8 }));
    r.persistImpl = (facts) => {
      if (facts.some((f) => (f.text as string).startsWith('bad'))) throw new FactsNotStoredError(facts, { why: 'rejected' });
    };
    await r.poll();
    expect(r.errors).toEqual([expect.stringContaining('2 facts dropped')]);
    expect(readState(r.stateFile)[file].waiting).toMatchObject({ count: 1, partly: true });
  });

  it.each([
    // Two are set aside in the first try; one write that passes costs two more, once.
    ['with no other write', 0, ['five', 'four', 'one', 'six']],
    ['with one other write in the middle of the outage', 2, ['one', 'six']],
  ])('the rest of a partly stored window outlives an outage %s', async (_name, passAt, kept) => {
    const r = setup();
    writeFile(r.home, 's1', 2);
    const window = ['one', 'two', 'three', 'four', 'five', 'six'];
    r.extractor = async (messages) =>
      (messages[0]!.content.includes('s2') ? ['other'] : window).map((text) => ({ text, importance: 0.8 }));
    const stored: string[] = [];
    let passes = 1;
    let down = true;
    r.persistImpl = (facts) => {
      // The whole write is refused, 'one' passes alone, then nothing does.
      const other = facts.every((f) => f.text === 'other');
      if (down && !other && (facts.length > 1 || passes-- <= 0)) throw new FactsNotStoredError(facts, { why: 'rejected' });
      stored.push(...facts.map((f) => f.text as string));
    };
    let at = Date.now();
    const now = jest.spyOn(Date, 'now').mockImplementation(() => at);
    let round = 0;
    try {
      await r.poll(1, 24, () => {
        at += 40 * 60_000;
        if (++round === passAt) writeFile(r.home, 's2', 2, 's2 ');
        if (round === 18) down = false;
        // A write after the outage: what waits alone is sent with it.
        if (round === 20) writeFile(r.home, 's3', 2, 's2 ');
      });
    } finally {
      now.mockRestore();
    }
    expect(stored.filter((t) => t !== 'other').sort()).toEqual(kept);
  });

  it('a backlog is read in pieces of the normal number of turns, the last one too', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 7);
    await r.poll(1, 6);
    expect(r.calls.map((c) => c.messages.length)).toEqual([4, 4, 4, 2]);
    expect(readState(r.stateFile)[file].offset).toBe(fs.statSync(file).size);
  });

  it('a backlog is read at most 20 pieces an hour', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 50);
    let rounds = 0;
    let now: jest.SpyInstance | undefined;
    try {
      await r.poll(1, 30, () => {
        if (++rounds !== 25) return;
        expect(r.calls).toHaveLength(20);
        const at = Date.now() + 61 * 60_000;
        now = jest.spyOn(Date, 'now').mockReturnValue(at);
      });
    } finally {
      now?.mockRestore();
    }
    expect(r.calls).toHaveLength(25);
    expect(readState(r.stateFile)[file].offset).toBe(fs.statSync(file).size);
  });

  it('a file cut during a backlog does not stay in catch-up', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 0);
    // Numbered events, as OpenClaw writes them: the mark follows them after a cut.
    let seq = 0;
    const say = (turn: number) => {
      for (const [type, data] of [
        ['prompt.submitted', { prompt: `user ${turn}` }],
        ['model.completed', { assistantTexts: [`assistant ${turn}`] }],
      ] as const) {
        fs.appendFileSync(file, `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type, sourceSeq: ++seq, data })}\n`);
      }
    };
    fs.writeFileSync(file, '');
    for (let turn = 1; turn <= 9; turn++) say(turn);
    let round = 0;
    await r.poll(1, 8, () => {
      round++;
      // OpenClaw cuts the two oldest turns from the front.
      if (round === 1) fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('\n').slice(4).join('\n'));
      // One turn more, below the interval of 2, after the backlog is read.
      if (round === 6) say(10);
    });
    expect(r.calls.map((c) => c.messages.length)).toEqual([4, 4, 4, 4, 2]);
    expect(r.calls.map((c) => c.messages[0]!.content)).toEqual(['user 1', 'user 3', 'user 5', 'user 7', 'user 9']);
  });

  it('a busy service is waited out for the time it states', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why: 'busy', retryAfterS: 7200 }); };
    const before = Date.now();
    await r.poll();
    expect(readState(r.stateFile)[file].retryAt).toBeGreaterThanOrEqual(before + 7_200_000);
  });

  /** The first write stores nothing and says fact 'two' may be stored, under `id-two`. */
  const oneUnconfirmed = (r: Run) => {
    r.extractor = async () => [{ text: 'two', importance: 0.8 }, { text: 'three', importance: 0.8 }];
    r.persistImpl = (facts) => {
      if (r.writes.length === 1) {
        throw new FactsNotStoredError(facts, { why: 'other' }, new Map([[facts[0], 'id-two']]));
      }
    };
  };

  it('an unconfirmed fact waits 30 minutes and is not sent again when the vault holds it', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    oneUnconfirmed(r);
    r.isStored = async () => true;
    const before = Date.now();
    await r.poll();
    expect(readState(r.stateFile)[file].retryAt).toBeGreaterThanOrEqual(before + UNCONFIRMED_WAIT_MS);
    expect(UNCONFIRMED_WAIT_MS).toBe(30 * 60 * 1000);
    expect(r.lookups).toEqual([]);
  });

  it('what the vault holds of the unconfirmed facts is not sent again', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    oneUnconfirmed(r);
    r.isStored = async () => true;
    await r.poll(1, 2, again(file));
    expect(r.lookups).toEqual(['id-two']);
    expect(r.writes).toEqual([['two', 'three'], ['three']]);
  });

  it('an unconfirmed fact that the vault does not hold is sent again', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    oneUnconfirmed(r);
    await r.poll(1, 2, again(file));
    expect(r.lookups).toEqual(['id-two']);
    expect(r.writes).toEqual([['two', 'three'], ['two', 'three']]);
    expect(readState(r.stateFile)[file].offset).toBeGreaterThan(0);
  });

  it('while the lookup fails nothing is sent, and it waits again', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    oneUnconfirmed(r);
    r.isStored = async () => { throw new Error('read refused'); };
    const before = Date.now();
    await r.poll(1, 3, again(file));
    expect(r.lookups).toEqual(['id-two', 'id-two']);
    expect(r.writes.length).toBe(1);
    expect(readState(r.stateFile)[file]).toMatchObject({ offset: 0 });
    expect(readState(r.stateFile)[file].retryAt).toBeGreaterThanOrEqual(before + UNCONFIRMED_WAIT_MS);
  });

  it('when the vault holds all unconfirmed facts, the mark moves and nothing is sent', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why: 'other' }, new Map([[facts[0], 'id-a']])); };
    r.isStored = async () => true;
    await r.poll(1, 2, again(file));
    expect(r.writes.length).toBe(1);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  /** As `again`, and the facts have been waiting for `ms`. */
  const aged = (file: string, ms: number) => (marks: Marks) => {
    const entry = marks[file];
    if (!entry.waiting) return;
    entry.retryAt = 1;
    entry.waiting.since = Date.now() - ms;
  };

  it.each(['quota', 'busy', 'other'] as const)('a write not made (%s) is given up after 24 hours', async (why) => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw new FactsNotStoredError(facts, { why }); };
    await r.poll(1, 2, aged(file, HELD_MAX_MS));
    expect(HELD_MAX_MS).toBe(24 * 60 * 60 * 1000);
    expect(r.writes.length).toBe(1);
    expect(r.warns.filter((w) => w.includes('gave up'))).toEqual([
      expect.stringMatching(/: gave up on 1 waiting facts \(after 24 hours\)$/),
    ]);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('shortly before 24 hours the fact still waits, and is written', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { if (r.writes.length === 1) throw new Error('relay down'); };
    await r.poll(1, 2, aged(file, HELD_MAX_MS - 60_000));
    expect(r.writes.length).toBe(2);
  });

  it('the 24 hours count from the first failed write', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { throw new Error('relay down'); };
    await r.poll();
    const since = (readState(r.stateFile)[file] as any).waiting.since;
    presetState(r.stateFile, { [file]: { ...readState(r.stateFile)[file], retryAt: 1 } });
    await r.poll();
    expect((readState(r.stateFile)[file] as any).waiting.since).toBe(since);
  });

  // A second `poll` is a new poller: what the first one held is gone.
  it.each<[string, (facts: ExtractedFactLike[]) => FactsNotStoredError]>([
    ['some facts stored', (facts) => new FactsNotStoredError(facts, { why: 'other' }, new Map(), true)],
    ['a fact that may be stored', (facts) => new FactsNotStoredError(facts, { why: 'other' }, new Map([[facts[0], 'id']]))],
  ])('after a restart a window with %s is not extracted again', async (_what, error) => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = (facts) => { throw error(facts); };
    await r.poll();
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(r.writes.length).toBe(1);
    expect(r.warns.filter((w) => w.includes('gave up'))).toEqual([
      expect.stringMatching(/: gave up on 1 waiting facts \(after a restart\)$/),
    ]);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('after a restart a window with nothing stored is extracted again', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { if (r.writes.length === 1) throw new Error('relay down'); };
    await r.poll();
    presetState(r.stateFile, { [file]: { ...readState(r.stateFile)[file], retryAt: 1 } });
    await r.poll();
    expect(r.calls.length).toBe(2);
    expect(r.writes.length).toBe(2);
  });

  it('outageBackoffMs doubles from 2 min and caps at 30 min', () => {
    expect([1, 2, 3, 4, 10].map(outageBackoffMs)).toEqual([120000, 240000, 480000, 960000, 1800000]);
  });
});

describe('deferred turns are kept (#781)', () => {
  it('interval 3, one turn per poll: extraction gets all three turns', async () => {
    const r = setup(3);
    const file = writeFile(r.home, 's1', 1);
    await r.poll();
    appendTurns(file, 2, 2);
    await r.poll();
    expect(r.calls.length).toBe(0);
    appendTurns(file, 3, 3);
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(r.calls[0].messages.map((m) => m.content)).toEqual([
      'user 1', 'assistant 1', 'user 2', 'assistant 2', 'user 3', 'assistant 3',
    ]);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });

  it('a cap-skipped file keeps its messages and is extracted on the next poll', async () => {
    const r = setup();
    writeFile(r.home, 'a', 2, 'A ');
    writeFile(r.home, 'b', 2, 'B ');
    await r.poll();
    await r.poll();
    expect(r.calls.length).toBe(2);
    const tags = r.calls.map((c) => c.messages[0].content[0]).sort();
    expect(tags).toEqual(['A', 'B']);
    expect(r.calls.every((c) => c.messages.length === 4)).toBe(true);
  });

  it('an old state file with a turnsAccum value still loads', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, { [file]: { offset: 0, turnsAccum: 1 } });
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
  });
});


describe('window slicing, stage isolation, reentrancy, truncation', () => {
  it('a window larger than one prompt is fully extracted across polls, nothing skipped', async () => {
    const r = setup();
    const file = path.join(sessionsDir(r.home), 'big.trajectory.jsonl');
    fs.writeFileSync(file, '');
    markAtBeginning(r.home, file);
    const big = 'x'.repeat(2500);
    const lines: string[] = [];
    for (let i = 1; i <= 10; i++) {
      lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: `u${i} ${big}` } }));
      lines.push(JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: [`a${i} ${big}`] } }));
    }
    fs.appendFileSync(file, lines.join('\n') + '\n');
    for (let i = 0; i < 12; i++) await r.poll();
    const sent = r.calls.flatMap((c) => c.messages.map((m) => m.content.split(' ')[0]));
    const expected = Array.from({ length: 10 }, (_, i) => [`u${i + 1}`, `a${i + 1}`]).flat();
    expect(sent).toEqual(expected);
    expect(r.calls.length).toBeGreaterThan(1);
    for (const c of r.calls) {
      const chars = c.messages.reduce((n, m) => n + `[${m.role}]: ${m.content}`.length + 2, 0);
      expect(chars).toBeLessThanOrEqual(12_002);
    }
    expect(readState(r.stateFile)[file].offset).toBe(fs.statSync(file).size);
  });

  it('a persist failure neither advances the offset nor counts as an outage retry', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.persistImpl = () => { throw new Error('disk full'); };
    await r.poll();
    expect(r.calls.length).toBe(1);
    const st = fs.existsSync(r.stateFile) ? readState(r.stateFile)[file] : undefined;
    expect(st === undefined || (st.offset === 0 && st.outageRetries === undefined)).toBe(true);
  });

  it('facts that could not be written are read again after a backoff; the mark moves once they are', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    let fail = true;
    r.persistImpl = () => { if (fail) throw new Error('not all facts were written (0 were)'); };
    await r.poll();
    expect(readState(r.stateFile)[file]).toMatchObject({ offset: 0, persistRetries: 1 });
    expect(readState(r.stateFile)[file].retryAt).toBeGreaterThan(Date.now());
    fail = false;
    await r.poll(); // still backing off
    expect(r.calls.length).toBe(1);
    presetState(r.stateFile, { [file]: { offset: 0, turnsAccum: 0, persistRetries: 1, retryAt: 1 } });
    await r.poll();
    expect(r.calls.length).toBe(2);
    expect(readState(r.stateFile)[file].offset).toBeGreaterThan(0);
    expect(readState(r.stateFile)[file].persistRetries).toBeUndefined();
  });

  it('only the facts that are not stored are written again, without a second extraction', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => [{ text: 'one', importance: 0.8 }, { text: 'two', importance: 0.8 }];
    r.persistImpl = () => {
      if (r.writes.length === 1) throw new FactsNotStoredError([{ text: 'two', importance: 0.8 }]);
    };
    let offsetWhileHeld = -1;
    await r.poll(1, 2, (marks) => {
      offsetWhileHeld = readState(r.stateFile)[file].offset;
      marks[file] = { offset: 0, turnsAccum: 0, persistRetries: 1, retryAt: 1 };
    });
    expect(offsetWhileHeld).toBe(0);
    expect(r.writes).toEqual([['one', 'two'], ['two']]);
    expect(r.calls.length).toBe(1);
    expect(readState(r.stateFile)[file].offset).toBeGreaterThan(0);
  });

  it('overlapping polls do not double-extract', async () => {
    const r = setup();
    writeFile(r.home, 's1', 2);
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    r.extractor = async () => { await gate; return [{ text: 'f', importance: 0.8 }]; };
    const p = r.poll(2);
    await new Promise((res) => setTimeout(res, 50));
    release();
    await p;
    expect(r.calls.length).toBe(1);
  });

  it('a mark behind the end of the file goes to the end: old text is not read again', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, { [file]: { offset: 999_999, turnsAccum: 0, outageRetries: 2, retryAt: 1 } });
    await r.poll();
    expect(readState(r.stateFile)[file]).toEqual({ offset: fs.statSync(file).size, turnsAccum: 0 });
    appendTurns(file, 3, 4);
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(r.calls[0].messages[0].content).toBe('user 3');
  });

  it('an oversized single message is sent budget-sized and logged as a warning', async () => {
    const r = setup();
    const file = path.join(sessionsDir(r.home), 'huge.trajectory.jsonl');
    fs.writeFileSync(file, '');
    markAtBeginning(r.home, file);
    fs.appendFileSync(file, [
      JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: 'z'.repeat(30_000) } }),
      JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: ['ok'] } }),
      JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: 'second' } }),
      JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: ['ok2'] } }),
    ].join('\n') + '\n');
    await r.poll();
    expect(r.calls.length).toBe(1);
    expect(r.calls[0].messages.length).toBe(1);
    expect(r.warns.some((w) => w.includes('huge.trajectory.jsonl') && w.includes('30000 chars'))).toBe(true);
    expect(r.warns.some((w) => w.includes('zzzz'))).toBe(false);
  });
});

describe('cut-off reply', () => {
  it('drops the window after two cycles and says so', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    r.extractor = async () => { throw new LLMTruncatedError('claude-sonnet-5-6', 32_000); };
    await r.poll();
    expect(readState(r.stateFile)[file].offset).toBe(0);
    presetState(r.stateFile, { [file]: { offset: 0, turnsAccum: 0, outageRetries: 0, cutOffs: 1, retryAt: 1 } });
    await r.poll();
    expect(r.calls.length).toBe(2);
    expect(readState(r.stateFile)[file].offset).toBe(fs.statSync(file).size);
    expect(r.warns.some((w) => w.includes('2 times in a row (LLMTruncatedError); giving up on'))).toBe(true);
  });

  it('an outage before does not use up the two tries', async () => {
    const r = setup();
    const file = writeFile(r.home, 's1', 2);
    presetState(r.stateFile, { [file]: { offset: 0, turnsAccum: 0, outageRetries: 1, retryAt: 1 } });
    r.extractor = async () => { throw new LLMTruncatedError('claude-sonnet-5-6', 32_000); };
    await r.poll();
    expect(readState(r.stateFile)[file]).toMatchObject({ offset: 0, outageRetries: 1, cutOffs: 1 });
  });
});
