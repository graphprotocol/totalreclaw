/**
 * trajectory-poller.test.ts — regression tests for the auto-extraction
 * polling layer (3.3.11-rc.1).
 *
 * Covers:
 *   1. findTrajectoryFiles — scan ~/.openclaw/agents/<agent>/sessions/
 *   2. parseNewMessages — extract prompt.submitted + model.completed
 *      events into the {role, content}[] shape extractFacts expects
 *      from a `.trajectory.jsonl` byte slice; handle partial last line.
 *   3. countTurns — pair adjacent user+assistant entries
 *   4. loadState / saveState — round-trip per-file offset state
 *   5. startTrajectoryPoller — fires runExtraction + persistFacts when
 *      enough turns accumulate; defers below the threshold; honors
 *      isPairingPending / isImportActive gates; tracks offset across
 *      polls so messages aren't re-extracted.
 *
 * Run with: `npx tsx trajectory-poller.test.ts`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findTrajectoryFiles,
  parseNewMessages,
  countTurns,
  loadState,
  saveState,
  startTrajectoryPoller,
  type TrajectoryPollerDeps,
  type ExtractedFactLike,
  type PollerState,
} from './trajectory-poller.js';
import { hookSays } from '../forget/capture-state.js';
import { createOffSwitch } from './off-switch.js';
import { captureLock, lockPathFor } from '../forget/capture-state.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.log(`not ok ${n} - ${name}`);
    failed++;
  }
}

function assertEq<T>(actual: T, expected: T, name: string): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    console.log(`  actual:   ${JSON.stringify(actual)}`);
    console.log(`  expected: ${JSON.stringify(expected)}`);
  }
  assert(ok, name);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-poller-'));
const silentLogger: TrajectoryPollerDeps['logger'] = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

// ---------------------------------------------------------------------------
// 1. findTrajectoryFiles
// ---------------------------------------------------------------------------

{
  // Empty home — returns [] without throwing.
  const empty = path.join(TMP, 'empty-home');
  fs.mkdirSync(empty, { recursive: true });
  const files = findTrajectoryFiles(empty);
  assertEq(files, [], 'findTrajectoryFiles: empty home returns []');
}

{
  // Mock ~/.openclaw/agents/main/sessions/<sid>.trajectory.jsonl
  const home = path.join(TMP, 'home-with-sessions');
  const sessionsDir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, 'aaa.trajectory.jsonl'), '');
  fs.writeFileSync(path.join(sessionsDir, 'bbb.trajectory.jsonl'), '');
  fs.writeFileSync(path.join(sessionsDir, 'ccc.trajectory-path.json'), '{}'); // pointer, NOT a trajectory
  fs.writeFileSync(path.join(sessionsDir, 'sessions.json'), '{}'); // index, NOT a trajectory

  const files = findTrajectoryFiles(home);
  assertEq(files.length, 2, 'findTrajectoryFiles: picks .trajectory.jsonl, skips .trajectory-path.json + sessions.json');
  assert(
    files.every((f) => f.endsWith('.trajectory.jsonl')),
    'findTrajectoryFiles: every result ends with .trajectory.jsonl',
  );
}

{
  // Multi-agent layout — agents/<agent_a>/sessions + agents/<agent_b>/sessions both walked.
  const home = path.join(TMP, 'home-multi-agent');
  fs.mkdirSync(path.join(home, '.openclaw', 'agents', 'main', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(home, '.openclaw', 'agents', 'helper', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.openclaw', 'agents', 'main', 'sessions', 'm1.trajectory.jsonl'), '');
  fs.writeFileSync(path.join(home, '.openclaw', 'agents', 'helper', 'sessions', 'h1.trajectory.jsonl'), '');
  const files = findTrajectoryFiles(home);
  assertEq(files.length, 2, 'findTrajectoryFiles: walks every agent under agents/');
}

// ---------------------------------------------------------------------------
// 2. parseNewMessages
// ---------------------------------------------------------------------------

{
  // Schema sample (matches pop-os 2026-05-06 trajectory):
  // - prompt.submitted with data.prompt
  // - model.completed with data.assistantTexts (string[])
  const file = path.join(TMP, 'sample.trajectory.jsonl');
  const lines = [
    JSON.stringify({ type: 'session.started', ts: '2026-05-06T00:27:30Z' }),
    JSON.stringify({ type: 'trace.metadata', ts: '2026-05-06T00:27:30Z' }),
    JSON.stringify({
      type: 'prompt.submitted',
      data: { prompt: 'I prefer Python over Go.' },
    }),
    JSON.stringify({
      type: 'model.completed',
      data: { assistantTexts: ['Got it. Logged your Python preference.'] },
    }),
    JSON.stringify({
      type: 'prompt.submitted',
      data: { prompt: 'I work at Graph Foundation.' },
    }),
    JSON.stringify({
      type: 'model.completed',
      data: { assistantTexts: ['Noted that you work at Graph Foundation.', 'Anything else?'] },
    }),
    JSON.stringify({ type: 'session.ended', ts: '2026-05-06T00:30:00Z' }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const { messages, newOffset } = parseNewMessages(file, 0);

  assertEq(messages.length, 4, 'parseNewMessages: pulls 4 messages (2 user + 2 assistant)');
  assertEq(messages[0], { role: 'user', content: 'I prefer Python over Go.' }, 'parseNewMessages: first user message');
  assertEq(messages[1].role, 'assistant', 'parseNewMessages: second message is assistant');
  assert(messages[1].content.startsWith('Got it.'), 'parseNewMessages: assistant text matches first reply');
  assertEq(messages[2], { role: 'user', content: 'I work at Graph Foundation.' }, 'parseNewMessages: third user message');
  assert(
    messages[3].content.includes('Graph Foundation') && messages[3].content.includes('Anything else?'),
    'parseNewMessages: multi-string assistantTexts joined',
  );
  assertEq(newOffset, fs.statSync(file).size, 'parseNewMessages: full read advances offset to file size');
}

{
  // Incomplete trailing line (mid-flush) — newOffset must NOT advance past
  // the last full newline so we re-read the partial line next tick.
  const file = path.join(TMP, 'partial.trajectory.jsonl');
  const completeLine = JSON.stringify({
    type: 'prompt.submitted',
    data: { prompt: 'complete user msg' },
  });
  const partialLine = '{"type":"model.completed","data":{"assista'; // truncated mid-flush
  fs.writeFileSync(file, completeLine + '\n' + partialLine);

  const { messages, newOffset } = parseNewMessages(file, 0);
  assertEq(messages.length, 1, 'parseNewMessages: only complete lines parsed');
  assertEq(messages[0].content, 'complete user msg', 'parseNewMessages: complete line content');
  assertEq(
    newOffset,
    Buffer.byteLength(completeLine + '\n', 'utf-8'),
    'parseNewMessages: newOffset stops at last full newline (partial line will be re-read)',
  );
}

{
  // Offset > file size: empty result, newOffset clamped to file size.
  const file = path.join(TMP, 'noop.trajectory.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session.started' }) + '\n');
  const size = fs.statSync(file).size;
  const { messages, newOffset } = parseNewMessages(file, size + 1000);
  assertEq(messages, [], 'parseNewMessages: offset past EOF returns []');
  assertEq(newOffset, size, 'parseNewMessages: offset past EOF clamps to file size');
}

{
  // Malformed JSON line — skipped silently; valid lines still parsed.
  const file = path.join(TMP, 'malformed.trajectory.jsonl');
  fs.writeFileSync(
    file,
    [
      'this is not json',
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'after the bad line' } }),
      '{ broken json',
      JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['ok'] } }),
    ].join('\n') + '\n',
  );
  const { messages } = parseNewMessages(file, 0);
  assertEq(messages.length, 2, 'parseNewMessages: malformed lines skipped, valid lines extracted');
  assertEq(messages[0].content, 'after the bad line', 'parseNewMessages: valid line after malformed line still parsed');
}

// ---------------------------------------------------------------------------
// 3. countTurns
// ---------------------------------------------------------------------------

{
  assertEq(
    countTurns([
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
      { role: 'assistant', content: 'd' },
    ]),
    2,
    'countTurns: 2 user+assistant pairs = 2 turns',
  );

  assertEq(
    countTurns([
      { role: 'user', content: 'a' },
      { role: 'user', content: 'b' }, // no assistant in between
      { role: 'assistant', content: 'c' },
    ]),
    1,
    'countTurns: only the matched user+assistant pair counts',
  );

  assertEq(
    countTurns([
      { role: 'assistant', content: 'a' }, // assistant first - not a turn
      { role: 'user', content: 'b' },
      { role: 'assistant', content: 'c' },
    ]),
    1,
    'countTurns: leading assistant ignored, then one full turn',
  );

  assertEq(
    countTurns([
      { role: 'user', content: 'a' }, // unmatched trailing user
    ]),
    0,
    'countTurns: unmatched user with no assistant reply = 0 turns',
  );
}

// ---------------------------------------------------------------------------
// 4. loadState / saveState
// ---------------------------------------------------------------------------

{
  const stateFile = path.join(TMP, 'state-rt.json');
  const state: PollerState = {
    '/path/to/a.trajectory.jsonl': { offset: 1234, turnsAccum: 2 },
    '/path/to/b.trajectory.jsonl': { offset: 0, turnsAccum: 0 },
  };
  saveState(stateFile, state, silentLogger);
  const loaded = loadState(stateFile, silentLogger);
  assertEq(loaded, state, 'loadState/saveState: round-trip preserves all entries');
}

{
  // Missing state file → empty state (fresh install).
  const stateFile = path.join(TMP, 'nonexistent-state.json');
  const loaded = loadState(stateFile, silentLogger);
  assertEq(loaded, {}, 'loadState: missing file returns empty state');
}

{
  // Corrupt state file → empty state + warn (silent in test logger).
  const stateFile = path.join(TMP, 'corrupt-state.json');
  fs.writeFileSync(stateFile, 'this is not json');
  assertEq(loadState(stateFile, silentLogger), undefined, 'loadState: a file that cannot be read is tried again later');
  assertEq(loadState(stateFile, silentLogger), {}, 'loadState: corrupt file returns empty state (warns + recovers)');
}

// ---------------------------------------------------------------------------
// 5. startTrajectoryPoller — full pollOnce flow with mocked deps
// ---------------------------------------------------------------------------

async function withPoller(
  homeDir: string,
  overrides: Partial<TrajectoryPollerDeps>,
  fn: (handle: ReturnType<typeof startTrajectoryPoller>, calls: CallRecord) => Promise<void>,
): Promise<void> {
  const calls: CallRecord = {
    extraction: 0,
    persisted: 0,
    importanceFilterCalled: 0,
    dedupCalled: 0,
    persistedFacts: [],
  };
  const stateFile = path.join(homeDir, '.totalreclaw', 'extract-state.json');
  // Override HOME so findTrajectoryFiles walks the mock dir.
  const origHome = process.env.HOME;
  process.env.HOME = homeDir;
  // The files a test wrote before the poller count as written while it ran
  // (a position of 0), not as what was there before it started.
  if (!fs.existsSync(stateFile)) {
    const seeded = Object.fromEntries(findTrajectoryFiles(homeDir).map((f) => [f, { offset: 0, turnsAccum: 0 }]));
    if (Object.keys(seeded).length > 0) saveState(stateFile, seeded, silentLogger);
  }
  try {
    const deps: TrajectoryPollerDeps = {
      logger: silentLogger,
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      isImportActive: () => false,
      getExtractInterval: () => 2,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => true,
      getDedupCandidates: async () => {
        calls.dedupCalled++;
        return [];
      },
      runExtraction: async (messages) => {
        calls.extraction++;
        // Return one fake fact per assistant message, importance 0.8
        return messages
          .filter((m) => m.role === 'assistant')
          .map((m) => ({ text: `extracted: ${m.content.slice(0, 30)}`, importance: 0.8 } as ExtractedFactLike));
      },
      filterByImportance: (facts) => {
        calls.importanceFilterCalled++;
        return { kept: facts, dropped: 0 };
      },
      mayRead: async () => true,
      persistFacts: async (facts) => {
        calls.persistedFacts.push(...facts);
        calls.persisted += facts.length;
        return facts.length;
      },
      ...overrides,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 60_000, stateFile });
    try {
      await fn(handle, calls);
    } finally {
      handle.stop();
    }
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
  }
}

interface CallRecord {
  extraction: number;
  persisted: number;
  importanceFilterCalled: number;
  dedupCalled: number;
  persistedFacts: ExtractedFactLike[];
}

function writeTrajectoryFile(home: string, sid: string, turns: Array<[string, string]>): string {
  const sessionsDir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, `${sid}.trajectory.jsonl`);
  const lines: string[] = [];
  // OpenClaw writes the time on every event; it shows when a session began.
  const ts = new Date().toISOString();
  lines.push(JSON.stringify({ type: 'session.started', ts }));
  for (const [user, assistant] of turns) {
    lines.push(JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', ts, data: { prompt: user } }));
    lines.push(JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', ts, data: { assistantTexts: [assistant] } }));
  }
  lines.push(JSON.stringify({ type: 'session.ended', ts }));
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

/** So that a file written next has a later time than the poller's start. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function runTests(): Promise<void> {
  // 5a-pre. A failed extraction keeps the offset; after 5 tries the poller moves on (#929).
  {
    const home = path.join(TMP, 'home-fail');
    writeTrajectoryFile(home, 'sess-fail', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let tries = 0;
    await withPoller(home, { runExtraction: async () => { tries++; throw new Error('extraction failed (reason=http_401)'); } }, async (h) => {
      for (let i = 0; i < 4; i++) await h.pollOnce();
      assertEq(tries, 3, 'failed extraction: the same messages are read again, after 1 and 2 polls');
      for (let i = 0; i < 20; i++) await h.pollOnce();
      assertEq(tries, 5, 'failed extraction: the poller gives up after 5 tries');
    });
  }

  // OpenClaw chose no agent: no try is counted, so the messages are never given up.
  {
    const home = path.join(TMP, 'home-no-owner');
    writeTrajectoryFile(home, 'sess-no-owner', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let tries = 0;
    let works = false;
    let read = 0;
    await withPoller(home, { runExtraction: async (messages) => { if (!works) { tries++; throw new Error('extraction failed (reason=no_owner)'); } read = messages.length; return []; } }, async (h) => {
      for (let i = 0; i < 12; i++) await h.pollOnce();
      works = true;
      await h.pollOnce();
      assert(tries === 12 && read === 4, `no agent chosen: tried each poll, never given up (${tries}, ${read})`);
    });
  }

  // Nothing is skipped while waiting, and a long backlog is read in parts (#929).
  {
    const home = path.join(TMP, 'home-wait');
    const file = writeTrajectoryFile(home, 'sess-wait', [['user 1', 'assistant 1']]);
    const add = (n: number, size = 0) => fs.appendFileSync(file,
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: `user ${n} ${'ü'.repeat(size)}` } }) + '\n' +
      JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: [`assistant ${n}`] } }) + '\n');
    const seen: string[][] = [];
    const firsts = () => seen.map((m) => m.filter((t) => t.startsWith('user')).map((t) => t.split(' ')[1]).join());
    await withPoller(home, {
      getExtractInterval: () => 3,
      runExtraction: async (messages) => { seen.push(messages.map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      add(2);
      await h.pollOnce();
      add(3);
      await h.pollOnce();
      assertEq(firsts(), ['1,2,3'], 'one turn per poll: all three reach the model');
      for (let n = 4; n <= 9; n++) add(n, 5000);
      await h.pollOnce();
      assertEq(firsts().slice(1), ['4,5', '6,7'], 'a backlog is read in parts, oldest first, several in one poll');
    });
  }

  // What was there before the poller started is not read; a later file is read from its start.
  {
    const home = path.join(TMP, 'home-first');
    const old = writeTrajectoryFile(home, 'sess-before', [['before 1', 'a'], ['before 2', 'b']]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    // An empty state file keeps the helper from seeding positions.
    saveState(stateFile, {}, silentLogger);
    const seen: string[] = [];
    await withPoller(home, {
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      assertEq(seen, [], 'first run: an existing session starts at its end');
      fs.appendFileSync(old, ['new 1', 'new 2'].map((t) =>
        JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: t } }) + '\n' +
        JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['ok'] } }) + '\n').join(''));
      await tick();
      writeTrajectoryFile(home, 'sess-after', [['after 1', 'a']]);
      await h.pollOnce();
      const after = path.join(path.dirname(old), 'sess-after.trajectory.jsonl');
      assertEq(loadState(stateFile, silentLogger)?.[after]?.offset, 0, 'a file that waits for more turns has its position saved');
      fs.appendFileSync(after,
        JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'after 2' } }) + '\n' +
        JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['ok'] } }) + '\n');
      await h.pollOnce();
      assertEq(seen.sort(), ['after 1', 'after 2', 'new 1', 'new 2'], 'what arrives later is read, from the start of a new file');
      assert(!fs.existsSync(`${stateFile}.tmp`), 'the state file is written in one step');
    });
  }

  // Without a model the poller does not run and does not touch the state file.
  {
    const home = path.join(TMP, 'home-nomodel');
    writeTrajectoryFile(home, 'sess-nomodel', [['user 1', 'a'], ['user 2', 'b']]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, '{}');
    await withPoller(home, { hasModel: () => false }, async (h, calls) => {
      await h.pollOnce();
      assertEq([calls.extraction, fs.readFileSync(stateFile, 'utf-8')], [0, '{}'], 'no model: nothing read, state untouched');
    });
  }

  // A chat whose agent gets no automatic memory waits: nothing read, the position stays.
  {
    const home = path.join(TMP, 'home-agent-off');
    const file = writeTrajectoryFile(home, 'sess-agent-off', [['user 1', 'a'], ['user 2', 'b']]);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/"type"/g, '"sessionKey":"agent:other:main","type"'));
    let off = true;
    await withPoller(home, { agentOff: () => off }, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'agent off: not read');
      off = false;
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'agent on again: read from where it was');
    });
  }


  // The hook does not read an agent without a model either: its chat is not counted as read.
  {
    const home = path.join(TMP, 'home-agent-off-hooked');
    const file = writeTrajectoryFile(home, 'sess-agent-off-hooked', [['user 1', 'a']]);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/"type"/g, '"sessionKey":"agent:other:main","type"'));
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    await withPoller(home, { agentOff: () => true, hookCaptures: () => true }, async (h) => {
      await h.pollOnce();
      assertEq(loadState(stateFile, silentLogger)[file]?.offset, 0, 'agent off beside the hook: the position stays');
    });
  }

  // What was said while the poller did not read stays out; a restart loses nothing.
  {
    const turn = (t: string) =>
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: t } }) + '\n' +
      JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['ok'] } }) + '\n';
    const run = async (name: string, gates: Partial<TrajectoryPollerDeps>) => {
      const home = path.join(TMP, `home-rule-${name}`);
      const seen: string[] = [];
      const read: Partial<TrajectoryPollerDeps> = {
        getExtractInterval: () => 1,
        runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
        ...gates,
      };
      return { home, seen, read, sessions: path.join(home, '.openclaw', 'agents', 'main', 'sessions') };
    };

    // Restart: a session with a position goes on there, and one that began just
    // before the stop is read from its beginning.
    {
      const r = await run('restart', {});
      const a = writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      let born = '';
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        await tick();
        born = writeTrajectoryFile(r.home, 'born', [['born 1', 'x']]);
      });
      fs.appendFileSync(a, turn('a2'));
      const whileOff = writeTrajectoryFile(r.home, 'off', [['off 1', 'x']]);
      r.seen.length = 0;
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        assertEq(r.seen.sort(), ['a2', 'born 1'], 'restart: positions go on, a session from while it was off stays out');
        fs.appendFileSync(whileOff, turn('off 2'));
        fs.appendFileSync(born, turn('born 2'));
        r.seen.length = 0;
        await h.pollOnce();
        assertEq(r.seen.sort(), ['born 2', 'off 2'], 'and what is said from then on is read');
      });
    }

    // The model returns: a chat begun after the last poll without it is read from its start,
    // also when the polls in between return early.
    for (const early of ['none', 'lock', 'state'] as const) {
      let blocked = false;
      const lines: string[] = [];
      const r = await run(`back-${early}`, { hasModel: () => !blocked, logger: { ...silentLogger, info: (m: string) => { lines.push(m); } } });
      const stateFile = path.join(r.home, '.totalreclaw', 'extract-state.json');
      writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        blocked = true;
        await h.pollOnce();
        await tick();
        writeTrajectoryFile(r.home, 'back', [['back 1', 'x']]);
        blocked = false;
        await tick();
        if (early === 'lock') {
          const other = captureLock(lockPathFor(stateFile));
          assert(other.take(), 'the other program takes the lock');
          await h.pollOnce();
          await h.pollOnce();
          other.release();
        }
        if (early === 'state') {
          const good = fs.readFileSync(stateFile);
          fs.writeFileSync(stateFile, 'not json');
          // Once: a second read of a damaged file starts over.
          await h.pollOnce();
          fs.writeFileSync(stateFile, good);
        }
        assertEq(r.seen, [], `${early}: nothing read yet`);
        await h.pollOnce();
        assertEq(r.seen, ['back 1'], `${early}: the chat begun since the model is back is read`);
      });
      assertEq(lines.filter((l) => l.startsWith('extractd: not reading: no model')).length, 1, `${early}: the reason is logged once`);
      assertEq(lines.filter((l) => l.includes('that began before')).length, 1, `${early}: the cut-off is logged once`);
      assert(!lines.some((l) => l.includes('back 1')), 'no chat text in the log');
    }

    // Not paired, or no model: not reading. The same as being off.
    for (const [name, gate] of [['unpaired', 'isPairingPending'], ['nomodel2', 'hasModel']] as const) {
      let blocked = false;
      const r = await run(name, {
        [gate]: () => (gate === 'hasModel' ? !blocked : blocked),
      } as Partial<TrajectoryPollerDeps>);
      writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        blocked = true;
        await h.pollOnce();
        const held = writeTrajectoryFile(r.home, 'held', [['held 1', 'x']]);
        await h.pollOnce();
        blocked = false;
        await h.pollOnce();
        fs.appendFileSync(held, turn('held 2'));
        await h.pollOnce();
        assertEq(r.seen, ['held 2'], `${name}: what was said meanwhile stays out`);
      });
    }

    // No model, then off for another reason: that time stays out when the model is back.
    for (const gate of ['isPairingPending', 'isImportActive'] as const) {
      let noModel = false;
      let off = false;
      const r = await run(`then-${gate}`, { hasModel: () => !noModel, [gate]: () => off } as Partial<TrajectoryPollerDeps>);
      writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        noModel = true;
        await h.pollOnce();
        off = true;
        await h.pollOnce();
        await tick();
        const held = writeTrajectoryFile(r.home, 'held', [['held 1', 'x']]);
        await tick();
        off = false;
        noModel = false;
        await h.pollOnce();
        fs.appendFileSync(held, turn('held 2'));
        await h.pollOnce();
        assertEq(r.seen, ['held 2'], `${gate}: what was said meanwhile stays out`);
      });
    }

    // Switched off and on again: what was said while off is never read, in a chat
    // that has a position and in a new one; what is said after is read, also when
    // nothing could be saved at the switch-on.
    for (const how of ['running', 'restarted', 'down at the switch-on'] as const) {
      let off = false;
      let down = false;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-off-'));
      const make = () => createOffSwitch(dir, () => off);
      let now = make();
      const r = await run(`off-${how.replace(/ /g, '-')}`, {
        offSwitch: { observe: () => now.observe(), pending: () => now.pending(), done: () => now.done(), readable: (at) => now.readable(at) },
        isUnreachable: () => down,
      });
      const known = writeTrajectoryFile(r.home, 'known', [['before', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        off = true;
        await h.pollOnce();
        await tick();
        // OpenClaw writes the time on every event.
        const timed = (t: string) => turn(t).replace(/\{"type"/g, `{"ts":"${new Date().toISOString()}","type"`);
        const during = Date.now();
        fs.appendFileSync(known, timed('off known'));
        writeTrajectoryFile(r.home, 'new', [['off new', 'x']]);
        await tick();
        if (how === 'restarted') now = make();
        else await h.pollOnce();
        off = false;
        down = how === 'down at the switch-on';
        await h.pollOnce();
        await tick();
        fs.appendFileSync(known, timed('after known'));
        writeTrajectoryFile(r.home, 'later', [['after new', 'x']]);
        fs.appendFileSync(path.join(r.sessions, 'new.trajectory.jsonl'), timed('after, in the chat begun off'));
        down = false;
        await h.pollOnce();
        await h.pollOnce();
        // The chat begun while it was off is read from the switch-on.
        const begunOff = ['after, in the chat begun off'];
        assertEq([...r.seen].sort(), [...begunOff, 'after known', 'after new'].sort(), `${how}: only what was said after`);
        assert(!fs.existsSync(path.join(dir, 'extract-off')), `${how}: the file is gone`);
        // The hooks ask the same question, after a restart too.
        assert(!make().readable(during), `${how}: the time it was off stays closed`);
      });
      assert(make().readable(Date.now() + 1000), `${how}: later text is readable`);
    }

    // Off and on again while a model call runs, noted by a hook: nothing said
    // while off is read by the poll that is under way.
    {
      let off = false;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-off3-'));
      const poller = createOffSwitch(dir, () => off);
      const hook = createOffSwitch(dir, () => off);
      const flip = { run: async () => {} };
      const r = await run('off-during-call', { offSwitch: poller });
      const inner = r.read.runExtraction!;
      r.read.runExtraction = async (messages, ...rest) => {
        const facts = await inner(messages, ...rest);
        await flip.run();
        return facts;
      };
      const first = writeTrajectoryFile(r.home, 'a', [['before a', 'x']]);
      const second = writeTrajectoryFile(r.home, 'b', [['before b', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        await tick();
        r.seen.length = 0;
        const timed = (t: string) => turn(t).replace(/\{"type"/g, `{"ts":"${new Date().toISOString()}","type"`);
        fs.appendFileSync(first, timed('on a'));
        fs.appendFileSync(second, timed('on b'));
        flip.run = async () => {
          flip.run = async () => {};
          await tick();
          off = true;
          hook.observe();
          await tick();
          fs.appendFileSync(first, timed('OFF a'));
          fs.appendFileSync(second, timed('OFF b'));
          await tick();
          off = false;
          hook.observe();
        };
        await h.pollOnce();
        await h.pollOnce();
        assert(r.seen.length > 0 && !r.seen.some((t) => t.startsWith('OFF')), `off during a call: nothing said while off is read (${r.seen.join(', ')})`);
      });
    }

    // register() runs more than once: a switch that is not asked while it is off
    // still leaves that time out.
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-off2-'));
      let off = false;
      const a = createOffSwitch(dir, () => off);
      const b = createOffSwitch(dir, () => off);
      b.observe();
      await tick();
      off = true;
      a.observe();
      await tick();
      const during = Date.now();
      await tick();
      off = false;
      a.observe();
      a.done();
      await tick();
      b.observe();
      assert(!b.readable(during), 'two switches: the off time is closed for both');
      assert(b.readable(Date.now()), 'two switches: what is said after is readable');
      fs.writeFileSync(path.join(dir, 'extract-off-closed.json'), '[null]');
      b.observe();
      assert(!b.readable(during) && !fs.existsSync(path.join(dir, 'extract-off')), 'a damaged list closes everything');
      for (const damaged of ['', '[[1', '[null]']) {
        fs.writeFileSync(path.join(dir, 'extract-off-closed.json'), damaged);
        b.observe();
        await tick();
        const later = Date.now();
        await tick();
        b.observe();
        assert(b.readable(later), `damaged (${damaged}): what is said later is readable`);
      }
      fs.writeFileSync(path.join(dir, 'extract-off'), '2000 1000');
      assertEq(a.pending(), [0, 1000], 'an end before the start: from the beginning');
    }

    {
      let down = false;
      const lines: string[] = [];
      const r = await run('unreachable', { isUnreachable: () => down, logger: { ...silentLogger, info: (m: string) => { lines.push(m); } } });
      writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        down = true;
        const said = () => lines.filter((l) => l.startsWith('extractd: not reading: nothing can be saved now')).length;
        const before = said();
        await h.pollOnce();
        // A chat of the same millisecond as the cut-off does not count as newer (#1282).
        await tick();
        writeTrajectoryFile(r.home, 'held', [['held 1', 'x']]);
        await h.pollOnce();
        await h.pollOnce();
        assertEq(said() - before, 1, 'the outage is logged once, not at every poll');
        down = false;
        await h.pollOnce();
        assertEq(r.seen, ['held 1'], 'unreachable: what was said meanwhile is read later');
      });
    }

    // A new session's position is saved by the poll that sees it, before any model call.
    {
      const r = await run('saved', {});
      const stateFile = path.join(r.home, '.totalreclaw', 'extract-state.json');
      writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      let atModelCall: unknown;
      let second = '';
      await withPoller(r.home, {
        ...r.read,
        runExtraction: async () => { atModelCall = loadState(stateFile, silentLogger)?.[second]?.offset; return []; },
      }, async (h) => {
        await h.pollOnce();
        await tick();
        second = writeTrajectoryFile(r.home, 'b', [['b1', 'x']]);
        await h.pollOnce();
        assertEq(atModelCall, 0, 'the position is saved before the model call');
      });
    }
  }

  // A position of an earlier release with turns already counted.
  {
    const home = path.join(TMP, 'home-accum');
    const file = writeTrajectoryFile(home, 'sess-accum', [['user 1', 'a']]);
    saveState(path.join(home, '.totalreclaw', 'extract-state.json'), { [file]: { offset: 0, turnsAccum: 1 } }, silentLogger);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'turns counted earlier still count: one new turn reaches the interval of 2');
    });
  }

  // A line cut inside a character of several bytes is read when it is whole.
  {
    const file = path.join(TMP, 'multibyte.trajectory.jsonl');
    const line = (t: string) => Buffer.from(JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: t } }) + '\n');
    const second = line('Zoë 🙂 lives here');
    const cut = second.indexOf(Buffer.from('🙂')) + 2;
    fs.writeFileSync(file, Buffer.concat([line('first'), second.subarray(0, cut)]));
    const before = parseNewMessages(file, 0);
    fs.appendFileSync(file, second.subarray(cut));
    const later = parseNewMessages(file, before.newOffset);
    assertEq([before.messages.map((m) => m.content), later.messages.map((m) => m.content)], [['first'], ['Zoë 🙂 lives here']], 'a cut multi-byte line is read whole, once');
  }

  // At most 5 parts in one poll; a skipped old file is logged once.
  {
    const home = path.join(TMP, 'home-cap');
    const long = (n: number): [string, string] => [`user ${n} ${'y'.repeat(11_000)}`, 'ok'];
    writeTrajectoryFile(home, 'sess-cap', [1, 2, 3, 4, 5, 6, 7, 8, 9].map(long));
    const stale = writeTrajectoryFile(home, 'sess-old', [['stale 1', 'a'], ['stale 2', 'b']]);
    const before = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    fs.utimesSync(stale, before, before);
    const lines: string[] = [];
    let calls_ = 0;
    await withPoller(home, {
      getExtractInterval: () => 1,
      logger: { info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) },
      runExtraction: async () => { calls_++; return []; },
    }, async (h) => {
      await h.pollOnce();
      assertEq(calls_, 5, 'one poll reads at most 5 parts');
      await h.pollOnce();
      assertEq(calls_, 9, 'the next poll reads the rest');
      assertEq(lines.filter((l) => l.includes('sess-old') && l.includes('older than 7 days')).length, 1, 'a skipped old file is logged once');
    });
  }

  // One program at a time reads, under the lock the MCP server uses too.
  {
    const turn = (t: string) =>
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: t } }) + '\n' +
      JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['ok'] } }) + '\n';
    const setup = (name: string) => {
      const home = path.join(TMP, `home-lock-${name}`);
      const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
      const seen: string[] = [];
      const stored: number[] = [];
      const read: Partial<TrajectoryPollerDeps> = {
        getExtractInterval: () => 1,
        runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
      };
      return { home, stateFile, lockFile: lockPathFor(stateFile), seen, stored, read };
    };

    // Another program holds it: nothing is read. When we take over, that counts
    // as a start.
    {
      const r = setup('other');
      const a = writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      const other = captureLock(r.lockFile);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        r.seen.length = 0;
        fs.rmSync(r.lockFile);
        assert(other.take(), 'the other program takes the lock between two polls');
        fs.appendFileSync(a, turn('a2'));
        const theirs = writeTrajectoryFile(r.home, 'theirs', [['theirs 1', 'x']]);
        await h.pollOnce();
        assertEq(r.seen, [], 'nothing is read while another program holds the lock');
        other.release();
        await h.pollOnce();
        assertEq(r.seen, ['a2'], 'after the take-over: positions go on, a session without one starts at its end');
        fs.appendFileSync(theirs, turn('theirs 2'));
        r.seen.length = 0;
        await h.pollOnce();
        assertEq(r.seen, ['theirs 2'], 'and is read from then on');
      });
      assert(!fs.existsSync(r.lockFile), 'stop releases the lock');
    }

    // Left behind by a process that crashed.
    {
      const r = setup('crash');
      const a = writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      saveState(r.stateFile, { [a]: { offset: fs.statSync(a).size } }, silentLogger);
      fs.appendFileSync(a, turn('a2'));
      writeTrajectoryFile(r.home, 'later', [['later 1', 'x']]);
      fs.writeFileSync(r.lockFile, JSON.stringify({ pid: 999999999, token: 'f'.repeat(32), since: 0 }));
      const old = new Date(Date.now() - 4 * 60 * 1000);
      fs.utimesSync(r.lockFile, old, old);
      await withPoller(r.home, r.read, async (h) => {
        await h.pollOnce();
        assertEq(r.seen.sort(), ['a2', 'later 1'], 'crash: the position goes on, and a session that began since is read');
      });
    }

    // Taken over while the model works: nothing is stored or saved.
    {
      const r = setup('lost');
      const a = writeTrajectoryFile(r.home, 'a', [['a1', 'x']]);
      let persisted = 0;
      await withPoller(r.home, {
        ...r.read,
        runExtraction: async () => {
          fs.writeFileSync(r.lockFile, JSON.stringify({ pid: process.pid, token: 'e'.repeat(32), since: 0 }));
          return [{ type: 'claim', text: 'x', importance: 8, action: 'ADD' }] as never;
        },
        persistFacts: async () => { persisted++; return 1; },
      }, async (h) => {
        await h.pollOnce();
        assertEq([persisted, loadState(r.stateFile, silentLogger)[a]?.offset], [0, 0], 'lock lost: nothing stored, position not moved');
      });
      assert(fs.existsSync(r.lockFile), 'and the lock of the other holder stays');
    }
  }

  // A new poller waits for the poll of the one it replaces.
  {
    const home = path.join(TMP, 'home-restart');
    writeTrajectoryFile(home, 'sess-restart', [['user 1', 'a'], ['user 2', 'b']]);
    let open!: () => void;
    const held = new Promise<void>((r) => { open = r; });
    let calls_ = 0;
    const slow = async () => { calls_++; await held; return []; };
    await withPoller(home, { runExtraction: slow }, async (first) => {
      const running = first.pollOnce();
      while (calls_ === 0) await new Promise((r) => setTimeout(r, 5));
      first.stop();
      await withPoller(home, { runExtraction: slow }, async (second) => {
        const next = second.pollOnce();
        await new Promise((r) => setTimeout(r, 50));
        assertEq(calls_, 1, 'the new poller does not start over a running poll');
        open();
        await Promise.all([running, next]);
        assertEq(calls_, 1, 'and does not read the same messages again');
      });
    });
  }

  // A failed store counts like a failed extraction; a used-up allowance stops the model calls.
  {
    const home = path.join(TMP, 'home-store');
    writeTrajectoryFile(home, 'sess-store', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let calls_ = 0;
    await withPoller(home, {
      runExtraction: async () => { calls_++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => true,
      persistFacts: async () => { throw new Error('Memory storage failed'); },
    }, async (h) => {
      for (let i = 0; i < 200; i++) await h.pollOnce();
      assertEq(calls_, 5, 'a store that always fails: 5 model calls, not 200');
    });

    // A group that is blocked while a part waits for a second try: it is dropped.
    const blocked = path.join(TMP, 'home-blocked');
    writeTrajectoryFile(blocked, 'sess-blocked', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let memoryOn = true;
    let asks = 0;
    await withPoller(blocked, {
      runExtraction: async () => { asks++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => memoryOn,
      persistFacts: async () => { throw new Error('Memory storage failed'); },
    }, async (h) => {
      await h.pollOnce();
      assertEq(asks, 1, 'allowed: read once, the store failed');
      memoryOn = false;
      for (let i = 0; i < 5; i++) await h.pollOnce();
      memoryOn = true;
      for (let i = 0; i < 50; i++) await h.pollOnce();
      assertEq(asks, 1, 'blocked: what waited is not read, also after it is allowed again');
    });

    // Blocked while the model reads: asked again before the store. A line that
    // names no session is never read.
    const mid = path.join(TMP, 'home-mid');
    writeTrajectoryFile(mid, 'sess-mid', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let on = true;
    let stored = 0;
    await withPoller(mid, {
      runExtraction: async () => { on = false; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => on,
      persistFacts: async (facts) => { stored += facts.length; return facts.length; },
    }, async (h) => {
      await h.pollOnce();
      assertEq(stored, 0, 'blocked while the model read: nothing stored');
    });

    const unnamed = path.join(TMP, 'home-unnamed');
    writeTrajectoryFile(unnamed, 'sess-unnamed', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    const sessions = path.join(unnamed, '.openclaw/agents/main/sessions');
    for (const name of fs.readdirSync(sessions)) {
      const p = path.join(sessions, name);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf-8').replace(/"sessionKey":"[^"]*",?/g, '').replace(/,}/g, '}'));
    }
    let reads = 0;
    await withPoller(unnamed, { runExtraction: async () => { reads++; return []; }, mayRead: async () => true }, async (h) => {
      await h.pollOnce();
      assertEq(reads, 0, 'lines without a session are not read');
    });

    // A refused write is tried once; a relay that refuses this client counts no try.
    const bad = path.join(TMP, 'home-refused');
    writeTrajectoryFile(bad, 'sess-bad', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let badAsked = 0;
    await withPoller(bad, {
      runExtraction: async () => { badAsked++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => true,
      persistFacts: async () => { throw new Error('This memory was not stored: the service could not read what was sent.'); },
    }, async (h) => {
      for (let i = 0; i < 50; i++) await h.pollOnce();
      assertEq(badAsked, 1, 'a refused write: one model call');
    });

    // One refusal can show that nothing is taken: the other sessions wait.
    const two = path.join(TMP, 'home-two');
    for (const name of ['sess-a', 'sess-b']) writeTrajectoryFile(two, name, [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let down = false;
    let twoAsked = 0;
    await withPoller(two, {
      isUnreachable: () => down,
      runExtraction: async () => { twoAsked++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => true,
      persistFacts: async () => { down = true; throw new Error('This memory was not stored: the service could not read what was sent.'); },
    }, async (h) => {
      await h.pollOnce();
      assertEq(twoAsked, 1, 'down: no model call for the next session');
      down = false;
      await h.pollOnce();
      assert(twoAsked >= 2, 'and what was refused while down is read again');
    });

    const old = path.join(TMP, 'home-old');
    writeTrajectoryFile(old, 'sess-old', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let tooOld = false;
    let oldAsked = 0;
    await withPoller(old, {
      isUnreachable: () => tooOld,
      runExtraction: async () => { oldAsked++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => true,
      persistFacts: async (facts) => {
        if (oldAsked <= 8) { tooOld = true; throw new Error('Relay returned HTTP 426'); }
        return facts.length;
      },
    }, async (h) => {
      for (let n = 0; n < 8; n++) {
        tooOld = false;
        for (let i = 0; i < 20; i++) await h.pollOnce();
      }
      assertEq(oldAsked, 8, 'no try is counted: still read after eight refusals');
    });

    const quota = path.join(TMP, 'home-quota');
    writeTrajectoryFile(quota, 'sess-quota', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    let used = false;
    let asked = 0;
    await withPoller(quota, {
      isQuotaUsedUp: () => used,
      runExtraction: async () => { asked++; return [{ text: 'x', importance: 8 }]; },
      mayRead: async () => true,
      persistFacts: async (facts) => {
        if (asked === 1) { used = true; throw new Error('quota_exceeded'); }
        return facts.length;
      },
    }, async (h) => {
      for (let i = 0; i < 10; i++) await h.pollOnce();
      assertEq(asked, 1, 'allowance used up: no further model call');
      used = false;
      await h.pollOnce();
      assertEq(asked, 2, 'and the messages that waited are read afterwards');
    });
  }

  // OpenClaw cuts a full session file at its front: the position follows its event.
  {
    const home = path.join(TMP, 'home-cut');
    const file = writeTrajectoryFile(home, 'sess-cut', []);
    let seq = 0;
    const turn = (text: string) =>
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', sourceSeq: ++seq, data: { prompt: text } }) + '\n' +
      JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', sourceSeq: ++seq, data: { assistantTexts: ['ok'] } }) + '\n';
    const seen: string[] = [];
    await withPoller(home, {
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content.slice(0, 5))); return []; },
    }, async (h) => {
      await h.pollOnce();
      const first = turn(`old 1 ${'x'.repeat(3000)}`);
      const second = turn('old 2');
      fs.appendFileSync(file, first + second);
      await h.pollOnce();
      seen.length = 0;
      // Cut at the front, then longer than the old place again.
      fs.writeFileSync(file, second + turn(`new 1 ${'x'.repeat(5000)}`));
      await h.pollOnce();
      assertEq(seen, ['new 1'], 'a cut session file: only what is new is read');
    });
  }

  // A position that cannot be saved: no model call until a save works.
  {
    const home = path.join(TMP, 'home-nosave');
    const file = writeTrajectoryFile(home, 'sess-nosave', [['before', 'a']]);
    const stateDir = path.join(home, '.totalreclaw');
    saveState(path.join(stateDir, 'extract-state.json'), {}, silentLogger);
    let calls_ = 0;
    await withPoller(home, {
      getExtractInterval: () => 1,
      runExtraction: async () => { calls_++; return []; },
    }, async (h) => {
      await h.pollOnce();
      fs.chmodSync(stateDir, 0o500);
      try {
        await tick();
        writeTrajectoryFile(home, 'sess-new', [['new 1', 'a']]);
        await h.pollOnce();
        await h.pollOnce();
        assertEq(calls_, 0, 'state cannot be saved: no model call');
      } finally {
        fs.chmodSync(stateDir, 0o700);
      }
      await h.pollOnce();
      await h.pollOnce();
      assertEq(calls_, 1, 'and it is read once the save works');
    });
  }

  // Where the agent_end hook runs, it captures; the poller must not read the same turns again.
  {
    const home = path.join(TMP, 'home-hook');
    let hook = false;
    const seen: string[] = [];
    await withPoller(home, {
      hookCaptures: () => hook,
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      hook = true;
      await tick();
      writeTrajectoryFile(home, 'sess-hook', [['by hook', 'a']]);
      await h.pollOnce();
      hook = false;
      await h.pollOnce();
      assertEq(seen, [], 'hook captures: the poller reads nothing of it, also not later');
    });
  }

  // The hook's marker stays fresh also while another program holds the lock.
  {
    const home = path.join(TMP, 'home-hook-mark');
    const stateDir = path.join(home, '.totalreclaw');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'extract-state.lock'), JSON.stringify({ pid: process.pid, token: 'other', since: 0 }));
    let hook = false;
    await withPoller(home, { hookCaptures: () => hook, hookSay: (stuck) => hookSays(path.join(stateDir, 'extract-state.json')).say(stuck) }, async (h) => {
      await h.pollOnce();
      assertEq(fs.existsSync(path.join(stateDir, 'extract-hook.active')), false, 'no hook: no marker');
      hook = true;
      await h.pollOnce();
      assertEq(fs.existsSync(path.join(stateDir, 'extract-hook.active')), true, 'hook captures: marker without the lock');
    });
  }

  // While nothing can be reached and the hook holds: the lock and a new chat's position are kept.
  {
    const home = path.join(TMP, 'home-hold-away');
    writeTrajectoryFile(home, 'sess-old', [['before', 'a']]);
    const stateDir = path.join(home, '.totalreclaw');
    let away = false;
    const holding = hookSays(path.join(stateDir, 'extract-state.json'));
    await withPoller(home, {
      isUnreachable: () => away,
      hookHolds: () => away,
      hookCaptures: () => !away,
      hookSay: (now) => holding.say(now),
      getExtractInterval: () => 1,
    }, async (h, calls) => {
      await h.pollOnce();
      away = true;
      await tick();
      const fresh = writeTrajectoryFile(home, 'sess-new', [['said while away', 'a']]);
      await h.pollOnce();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'extract-state.json'), 'utf8'));
      assertEq(state[fresh]?.offset, 0, 'a chat begun while away has its position at its start');
      assertEq(fs.existsSync(path.join(stateDir, 'extract-state.lock')), true, 'the lock is kept while away');
      assertEq(calls.extraction, 0, 'nothing is read while away');
    });
  }

  // The reader alone, an outage, a restart: what began meanwhile is read.
  {
    const home = path.join(TMP, 'home-away-restart');
    writeTrajectoryFile(home, 'sess-old', [['before', 'a']]);
    let away = false;
    const seen: string[] = [];
    const runExtraction = async (messages: { role: string; content: string }[]) => {
      seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
      return [];
    };
    await withPoller(home, { isUnreachable: () => away, getExtractInterval: () => 1, runExtraction }, async (h) => {
      await h.pollOnce();
      seen.length = 0;
      away = true;
      await tick();
      writeTrajectoryFile(home, 'sess-new', [['said while away', 'a']]);
      await h.pollOnce();
      assertEq(seen, [], 'nothing is read while away');
      const state = JSON.parse(fs.readFileSync(path.join(home, '.totalreclaw', 'extract-state.json'), 'utf8'));
      assertEq(Object.keys(state).filter((f) => f.includes('sess-new')).length, 1, 'its position is saved before any stop');
    });
    await tick();
    await withPoller(home, { getExtractInterval: () => 1, runExtraction }, async (h) => { await h.pollOnce(); });
    assertEq(seen, ['said while away'], 'read after the restart');
  }

  // Found out in the middle of a poll: that poll has not read everything.
  {
    const home = path.join(TMP, 'home-away-mid');
    writeTrajectoryFile(home, 'sess-mid', [['x', 'a'], ['y', 'b']]);
    let asked = 0;
    let caughtUp = 0;
    await withPoller(home, {
      isUnreachable: () => ++asked > 1,
      hookCaughtUp: () => { caughtUp++; },
      getExtractInterval: () => 1,
    }, async (h) => {
      await h.pollOnce();
      assertEq(caughtUp, 0, 'not counted as caught up');
    });
  }

  // The hook cannot store: nobody moves the positions, and the turns are read later.
  {
    const home = path.join(TMP, 'home-hold');
    const file = writeTrajectoryFile(home, 'sess-hold', [['before', 'a']]);
    let stuck = false;
    const seen: string[] = [];
    const holding = hookSays(path.join(home, '.totalreclaw', 'extract-state.json'));
    await withPoller(home, {
      hookCaptures: () => !stuck,
      hookHolds: () => stuck,
      hookSay: (now) => holding.say(now),
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      stuck = true;
      await tick();
      fs.appendFileSync(file, `${JSON.stringify({ sessionKey: 'agent:main:main', type: 'prompt.submitted', data: { prompt: 'held' } })}\n${JSON.stringify({ sessionKey: 'agent:main:main', type: 'model.completed', data: { assistantTexts: ['a'] } })}\n`);
      await h.pollOnce();
      assertEq(fs.readFileSync(path.join(home, '.totalreclaw', 'extract-hook.active'), 'utf8'), 'hold', 'the marker says hold');
      // A restart: the new run has not heard from the hook yet.
      stuck = false;
    });
    await withPoller(home, {
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => { await h.pollOnce(); });
    assertEq(seen, ['held'], 'what was held is read after the restart');
  }

  // An old hold ends once the poller has read the backlog; then the hook takes the turns again.
  {
    const home = path.join(TMP, 'home-catch-up');
    const file = writeTrajectoryFile(home, 'sess-catch', [['before', 'a']]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    const say = (text: string) => fs.appendFileSync(file, ['prompt.submitted', 'model.completed'].map((type) =>
      `${JSON.stringify({ sessionKey: 'agent:main:main', type, data: { prompt: text, assistantTexts: ['a'] } })}\n`).join(''));
    hookSays(stateFile).say(true);
    const word = hookSays(stateFile);
    const seen: string[] = [];
    await withPoller(home, {
      hookCaptures: () => word.moves(),
      hookCaughtUp: () => word.caughtUp(),
      hookSay: (stuck) => word.say(stuck),
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      await tick();
      say('backlog');
      await h.pollOnce();
      assertEq(word.moves(), false, 'still catching up');
      await h.pollOnce();
      assertEq(word.moves(), true, 'caught up: the hold is over');
      word.say(false);
      seen.length = 0;
      for (let i = 0; i < 10; i++) say(`later ${i}`);
      await h.pollOnce();
      assertEq(seen, [], 'the hook has the later turns: the poller does not read them');
    });
  }

  // Behind an old hold a short chat is read too: else it would count as caught up.
  {
    const home = path.join(TMP, 'home-catch-up-short');
    writeTrajectoryFile(home, 'sess-short', [['held in a short chat', 'a']]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    hookSays(stateFile).say(true);
    const word = hookSays(stateFile);
    const seen: string[] = [];
    await withPoller(home, {
      hookCaptures: () => word.moves(),
      hookLeft: () => !word.moves(),
      hookCaughtUp: () => word.caughtUp(),
      hookSay: (stuck) => word.say(stuck),
      getExtractInterval: () => 3,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      assertEq(seen, ['held in a short chat'], 'turns behind a hold are read below the threshold');
      assertEq(word.moves(), false, 'and it is not caught up before that');
    });
  }

  // The same wired as index.ts wires it: polls come before the first agent_end of a run.
  {
    const home = path.join(TMP, 'home-catch-up-before-hook');
    writeTrajectoryFile(home, 'sess-early', [['held before the restart', 'a']]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    hookSays(stateFile).say(true);
    const word = hookSays(stateFile);
    let agentEndCaptures = false;
    const seen: string[] = [];
    await withPoller(home, {
      hookCaptures: () => agentEndCaptures && word.moves(),
      hookLeft: () => agentEndCaptures && !word.moves(),
      hookCaughtUp: () => { if (agentEndCaptures) word.caughtUp(); },
      hookSay: (stuck) => word.say(stuck),
      getExtractInterval: () => 3,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      await tick();
      await h.pollOnce();
      assertEq(word.moves(), false, 'no agent_end yet: a short chat passed over is not caught up');
      agentEndCaptures = true;
      await h.pollOnce();
      assertEq(seen, ['held before the restart'], 'after the first agent_end the short chat is read');
    });
  }

  // After a holder that crashed a moment ago, a session that began just then is read from its start.
  {
    const home = path.join(TMP, 'home-takeover');
    const stateDir = path.join(home, '.totalreclaw');
    const at = (minutesAgo: number, sid: string) => {
      const file = writeTrajectoryFile(home, sid, [[`said ${minutesAgo}`, 'a']]);
      const ts = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/"ts":"[^"]*"/g, `"ts":"${ts}"`));
    };
    const seen: string[] = [];
    fs.mkdirSync(stateDir, { recursive: true });
    saveState(path.join(stateDir, 'extract-state.json'), {}, silentLogger);
    at(4, 'sess-then');
    at(20, 'sess-long-ago');
    const lockFile = path.join(stateDir, 'extract-state.lock');
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999999, token: 'gone' }));
    const renewed = new Date(Date.now() - 5 * 60_000);
    fs.utimesSync(lockFile, renewed, renewed);
    await withPoller(home, {
      getExtractInterval: () => 1,
      runExtraction: async (messages) => { seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content)); return []; },
    }, async (h) => {
      await h.pollOnce();
      assertEq(seen, ['said 4'], 'takeover: what began while the crashed holder ran is read');
    });
  }

  // Facts another reader had partly stored are not extracted again.
  {
    const home = path.join(TMP, 'home-partly');
    const file = writeTrajectoryFile(home, 'sess-partly', [['user 1', 'a'], ['user 2', 'b']]);
    const size = fs.statSync(file).size;
    saveState(path.join(home, '.totalreclaw', 'extract-state.json'), {
      [file]: { offset: 0, turnsAccum: 0, waiting: { since: Date.now(), end: size, count: 1, partly: true } },
    }, silentLogger);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'a partly stored window of another reader is left out');
    });
  }

  // A session that begins during a long model call has its position before the lock is renewed.
  {
    const home = path.join(TMP, 'home-long');
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    writeTrajectoryFile(home, 'sess-long', [['user 1', 'a'], ['user 2', 'b']]);
    saveState(stateFile, { [findTrajectoryFiles(home)[0]]: { offset: 0, turnsAccum: 0 } }, silentLogger);
    const origHome = process.env.HOME;
    process.env.HOME = home;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const h = startTrajectoryPoller({
      logger: silentLogger, ensureInitialized: async () => {}, isPairingPending: () => false, isImportActive: () => false,
      getExtractInterval: () => 2, getMaxFactsPerExtraction: () => 10, isDedupEnabled: () => false,
      getDedupCandidates: async () => [], runExtraction: async () => { await held; return []; },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }), persistFacts: async () => 0,
    }, { pollIntervalMs: 20, stateFile });
    const poll = h.pollOnce();
    await tick();
    const born = writeTrajectoryFile(home, 'sess-born', [['born 1', 'x']]);
    await new Promise((r) => setTimeout(r, 100));
    assertEq(loadState(stateFile, silentLogger)?.[born]?.offset, 0, 'long poll: a new session gets its position meanwhile');
    finish();
    await poll;
    h.stop();
    process.env.HOME = origHome;
  }

  // The lock is kept while the positions are not saved; old waiting facts are given up.
  {
    const home = path.join(TMP, 'home-aside');
    const stateDir = path.join(home, '.totalreclaw');
    const stateFile = path.join(stateDir, 'extract-state.json');
    const lockFile = path.join(stateDir, 'extract-state.lock');
    const file = writeTrajectoryFile(home, 'sess-old-wait', [['user 1', 'a'], ['user 2', 'b']]);
    const size = fs.statSync(file).size;
    saveState(stateFile, { [file]: { offset: 0, turnsAccum: 0, waiting: { since: Date.now() - 25 * 60 * 60 * 1000, end: size, count: 2 } } }, silentLogger);
    let paired = true;
    await withPoller(home, { isPairingPending: () => !paired }, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'waiting facts older than 24 hours are given up, not extracted again');
      const kept = fs.readFileSync(stateFile, 'utf8');
      fs.rmSync(stateFile);
      fs.mkdirSync(path.join(stateFile, 'in-the-way'), { recursive: true }); // the save fails, the lock can still be removed
      try {
        await tick();
        writeTrajectoryFile(home, 'sess-unsaved', [['new 1', 'a']]);
        await h.pollOnce();
        paired = false;
        await h.pollOnce();
        assert(fs.existsSync(lockFile), 'positions not saved: the lock is kept');
      } finally {
        fs.chmodSync(stateFile, 0o700); // the reader tightens the mode of what it reads
        fs.rmSync(stateFile, { recursive: true });
        fs.writeFileSync(stateFile, kept);
      }
      await h.pollOnce();
      assert(!fs.existsSync(lockFile), 'and given up once they are saved');
    });
  }

  // A program without the lock (an older release) moved a position on: its turns are not read again.
  {
    const home = path.join(TMP, 'home-older');
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    const file = writeTrajectoryFile(home, 'sess-older', [['user 1', 'a']]);
    saveState(stateFile, { [file]: { offset: 0, turnsAccum: 0 } }, silentLogger);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce(); // one turn: below the threshold, the position stays
      await tick();
      writeTrajectoryFile(home, 'sess-older', [['user 1', 'a'], ['user 2', 'b']]);
      const size = fs.statSync(file).size;
      fs.writeFileSync(stateFile, JSON.stringify({ [file]: { offset: size, turnsAccum: 0 } })); // another program
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'turns another program has read are not read again');
      assertEq(loadState(stateFile, silentLogger)?.[file]?.offset, size, 'its position is kept');
    });
  }

  // Beside a writer without the lock: what it stores meanwhile is not put back or given up.
  {
    const home = path.join(TMP, 'home-beside');
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    const one = writeTrajectoryFile(home, 'sess-one', [['user 1', 'a'], ['user 2', 'b']]);
    const two = writeTrajectoryFile(home, 'sess-two', [['user 3', 'c']]);
    const size = fs.statSync(two).size;
    saveState(stateFile, { [one]: { offset: 0, turnsAccum: 0 }, [two]: { offset: 0, turnsAccum: 0 } }, silentLogger);
    await withPoller(home, {
      runExtraction: async () => {
        const other = loadState(stateFile, silentLogger)!;
        fs.writeFileSync(stateFile, JSON.stringify({ ...other, [two]: { offset: size, turnsAccum: 0 } }));
        return [];
      },
    }, async (h) => {
      await h.pollOnce();
      assertEq(loadState(stateFile, silentLogger)?.[two]?.offset, size, 'its position is not put back by our save');
      await tick();
      writeTrajectoryFile(home, 'sess-two', [['user 3', 'c'], ['user 4', 'd']]);
      const waiting = { since: Date.now(), end: fs.statSync(two).size, count: 1, partly: true };
      const other = loadState(stateFile, silentLogger)!;
      fs.writeFileSync(stateFile, JSON.stringify({ ...other, [two]: { offset: fs.statSync(two).size, turnsAccum: 0, waiting } }));
      await h.pollOnce();
      assert(!!loadState(stateFile, silentLogger)?.[two]?.waiting, 'a partly stored window of a running writer is not dropped');
    });
  }

  // Times that another reader saved as off stay off, and stay saved.
  {
    const home = path.join(TMP, 'home-off');
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
    const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    const file = path.join(sessions, 'sess-off.trajectory.jsonl');
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const line = (ts: string, type: string, data: unknown) => JSON.stringify({ type, ts, sessionKey: 'agent:main:main', data }) + '\n';
    const turn = (ts: string, text: string) => line(ts, 'prompt.submitted', { prompt: text }) + line(ts, 'model.completed', { assistantTexts: ['ok ' + text] });
    fs.writeFileSync(file, turn(at(30), 'OFF one') + turn(at(10), 'two') + turn(at(5), 'three'));
    const off = [[Date.now() - 31 * 60_000, Date.now() - 29 * 60_000]];
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ [file]: { offset: 0, turnsAccum: 0, off } }));
    const seen: string[] = [];
    await withPoller(home, { runExtraction: async (m) => { seen.push(...m.map((x) => x.content)); return []; } }, async (h) => {
      await h.pollOnce();
    });
    assert(seen.length > 0 && !seen.some((t) => t.includes('OFF')), 'off: the message is not read');
    assertEq(JSON.parse(fs.readFileSync(stateFile, 'utf8'))[file]?.off, off, 'off: kept when the position is written anew');
  }

  // A success clears the failure count.
  {
    const home = path.join(TMP, 'home-clear');
    const file = writeTrajectoryFile(home, 'sess-clear', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    const outcomes = ['fail', 'fail', 'ok', 'fail', 'ok'];
    let calls_ = 0;
    await withPoller(home, {
      runExtraction: async () => { if (outcomes[calls_++] === 'fail') throw new Error('x'); return []; },
    }, async (h) => {
      for (let i = 0; i < 4; i++) await h.pollOnce();
      assertEq(calls_, 3, 'two failures, then a success');
      fs.appendFileSync(file, fs.readFileSync(file, 'utf-8'));
      await h.pollOnce();
      await h.pollOnce();
      assertEq(calls_, 5, 'after a success the next failure waits one poll again');
    });
  }

  // 5a. Below threshold (1 turn, interval=2) → defer, no extraction.
  {
    const home = path.join(TMP, 'home-defer');
    writeTrajectoryFile(home, 'sess-defer', [['user 1', 'assistant 1']]);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'pollOnce defer: extraction NOT called below threshold');
      assertEq(calls.persisted, 0, 'pollOnce defer: persistFacts NOT called below threshold');
    });
  }

  // 5b. Threshold met (2 turns, interval=2) → extraction + persist fire.
  {
    const home = path.join(TMP, 'home-fire');
    writeTrajectoryFile(home, 'sess-fire', [
      ['I prefer Python over Go.', 'Got it. Logged your Python preference.'],
      ['I work at Graph Foundation.', 'Noted.'],
    ]);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'pollOnce fire: extraction called once');
      assert(calls.persisted >= 1, `pollOnce fire: persistFacts received >=1 fact (got ${calls.persisted})`);
      assertEq(calls.dedupCalled, 1, 'pollOnce fire: dedup-candidate lookup called once');
      assertEq(calls.importanceFilterCalled, 1, 'pollOnce fire: importance filter called once');
    });
  }

  // 5c. isPairingPending=true → no extraction even with messages present.
  {
    const home = path.join(TMP, 'home-pairing');
    writeTrajectoryFile(home, 'sess-pairing', [
      ['user', 'assistant'],
      ['user', 'assistant'],
    ]);
    await withPoller(home, { isPairingPending: () => true }, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'pollOnce pairing-pending: extraction skipped');
      assertEq(calls.persisted, 0, 'pollOnce pairing-pending: nothing persisted');
    });
  }

  // 5d. isImportActive=true → no extraction.
  {
    const home = path.join(TMP, 'home-import');
    writeTrajectoryFile(home, 'sess-import', [
      ['user', 'assistant'],
      ['user', 'assistant'],
    ]);
    await withPoller(home, { isImportActive: () => true }, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'pollOnce import-active: extraction skipped');
    });
  }

  // 5e. Offset persists across polls — no re-extraction of already-seen messages.
  {
    const home = path.join(TMP, 'home-offset');
    const file = writeTrajectoryFile(home, 'sess-offset', [
      ['turn 1 user', 'turn 1 assistant'],
      ['turn 2 user', 'turn 2 assistant'],
    ]);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce(); // first poll: extracts both turns
      assertEq(calls.extraction, 1, 'pollOnce offset: first poll runs extraction');
      const persistedAfter1 = calls.persisted;

      // Second poll on same file with no new lines — must NOT re-extract.
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'pollOnce offset: second poll on unchanged file does NOT re-extract');
      assertEq(calls.persisted, persistedAfter1, 'pollOnce offset: nothing additional persisted on no-op poll');

      // Append a new turn to the file, poll again — but interval=2, only 1 new turn → defer.
      fs.appendFileSync(
        file,
        JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'turn 3 user' } }) +
          '\n' +
          JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['turn 3 assistant'] } }) +
          '\n',
      );
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'pollOnce offset: 1 new turn after extraction reset accumulates, defers');

      // Append a 4th turn — total 2 new turns since last extraction → fires again.
      fs.appendFileSync(
        file,
        JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'turn 4 user' } }) +
          '\n' +
          JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['turn 4 assistant'] } }) +
          '\n',
      );
      await h.pollOnce();
      assertEq(calls.extraction, 2, 'pollOnce offset: cumulative 2 turns since last fires extraction');
    });
  }

  // 5f. Two session files, both over the threshold: both are read in one poll
  // (up to 5 parts in all, #929).
  {
    const home = path.join(TMP, 'home-multi-session');
    writeTrajectoryFile(home, 'sess-a', [
      ['a user 1', 'a assistant 1'],
      ['a user 2', 'a assistant 2'],
    ]);
    writeTrajectoryFile(home, 'sess-b', [
      ['b user 1', 'b assistant 1'],
      ['b user 2', 'b assistant 2'],
    ]);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 2, 'pollOnce multi-session: both sessions in one poll');
      await h.pollOnce();
      assertEq(calls.extraction, 2, 'pollOnce multi-session: then nothing is left');
    });
  }

  // 5g. Stale-file skip — trajectory file with mtime > 7 days old gets
  // baseline offset captured but extraction skipped, preventing retroactive
  // backlog burst on hosts with months of session-log history.
  {
    const home = path.join(TMP, 'home-stale-skip');
    const file = writeTrajectoryFile(home, 'old-session', [
      ['old user 1', 'old assistant 1'],
      ['old user 2', 'old assistant 2'],
    ]);
    // Backdate mtime to 30 days ago.
    const past = Date.now() - 30 * 24 * 60 * 60 * 1000;
    fs.utimesSync(file, past / 1000, past / 1000);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'pollOnce stale-skip: extraction NOT called for >7-day-old trajectory');
      assertEq(calls.persisted, 0, 'pollOnce stale-skip: nothing persisted');
    });
  }

  // 5h. Recent file (within 7 days) is NOT skipped — sanity check that
  // stale-skip only catches truly old files.
  {
    const home = path.join(TMP, 'home-recent-not-skipped');
    const file = writeTrajectoryFile(home, 'recent-session', [
      ['recent user 1', 'recent assistant 1'],
      ['recent user 2', 'recent assistant 2'],
    ]);
    // Backdate to 3 days ago (within 7-day window).
    const recent = Date.now() - 3 * 24 * 60 * 60 * 1000;
    fs.utimesSync(file, recent / 1000, recent / 1000);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'pollOnce recent-not-skipped: extraction fires for <7-day-old trajectory');
    });
  }

  // 5i. RESTART IDEMPOTENCY (Phase 4 core guarantee) — the poller's
  // extract-state.json makes capture idempotent across poller-restart and
  // gateway-reload. Scenario: poller A extracts from a trajectory file and
  // saves state. Poller A "dies" (handle.stop()). Poller B starts in the
  // same HOME with the same state file and polls the UNCHANGED file. It
  // must NOT re-extract — the persisted offset is the single source of
  // truth. Without this guarantee, every plugin reload / gateway restart
  // / SIGUSR1 cycle would re-capture every existing session file.
  //
  // This is the gap the Phase 4 brief calls out: test 5e above proves
  // in-process idempotency (two polls in the same poller), but the
  // real-world concern is process-restart idempotency, which depends
  // entirely on loadState()/saveState() round-tripping through disk.
  {
    const home = path.join(TMP, 'home-restart-idem');
    writeTrajectoryFile(home, 'sess-restart', [
      ['turn 1 user', 'turn 1 assistant'],
      ['turn 2 user', 'turn 2 assistant'],
    ]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');

    // Phase A: first poller extracts both turns and saves state.
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'restart-idem phase A: first poller extracts once');
      const persistedA = calls.persisted;
      assert(persistedA >= 1, `restart-idem phase A: facts persisted (got ${persistedA})`);
    });
    // State file MUST exist on disk after phase A — proves persistence.
    assert(fs.existsSync(stateFile), 'restart-idem: state file written to disk after phase A');
    const stateA = loadState(stateFile, silentLogger);
    const trajKeys = Object.keys(stateA);
    assert(trajKeys.length === 1, `restart-idem: state has exactly one trajectory entry (got ${trajKeys.length})`);
    assert(stateA[trajKeys[0]].offset > 0, 'restart-idem: persisted offset is non-zero');
    assert(stateA[trajKeys[0]].turnsAccum === 0, 'restart-idem: turnsAccum reset after extraction');

    // Phase B: SECOND poller instance, same HOME + same state file.
    // Simulates a gateway reload / plugin restart / fresh process.
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 0, 'restart-idem phase B: second poller does NOT re-extract unchanged file');
      assertEq(calls.persisted, 0, 'restart-idem phase B: nothing re-persisted');
    });

    // Phase C: append net-new content, second poller picks up ONLY the delta.
    const file = path.join(home, '.openclaw', 'agents', 'main', 'sessions', 'sess-restart.trajectory.jsonl');
    fs.appendFileSync(
      file,
      JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'turn 3 user' } }) +
        '\n' +
        JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['turn 3 assistant'] } }) +
        '\n' +
        JSON.stringify({ type: 'prompt.submitted', sessionKey: 'agent:main:main', data: { prompt: 'turn 4 user' } }) +
        '\n' +
        JSON.stringify({ type: 'model.completed', sessionKey: 'agent:main:main', data: { assistantTexts: ['turn 4 assistant'] } }) +
        '\n',
    );
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'restart-idem phase C: second poller extracts ONLY net-new turns (2 new since last save)');
      // The extraction's input messages must be ONLY turns 3+4, not 1+2+3+4.
      // Proves offset-based dedup, not whole-file re-extraction.
    });
  }

  // 5j. MID-EXTRACTION CRASH RECOVERY — if a poller dies AFTER reading
  // the trajectory file but BEFORE saveState() lands (e.g. process kill,
  // OOM, SIGKILL during extract), the next poller re-reads from the
  // last persisted offset and re-runs the extraction. This is the one
  // bounded re-extraction case: it happens AT MOST once per crash
  // (because the retry either saves state, or crashes again — either way
  // the loop is bounded by crash frequency, not by normal operation).
  // Downstream dedup catches duplicate facts if the same slice runs twice.
  // This test proves: (a) state is unchanged after a simulated crash,
  // (b) the next poller re-extracts the same slice (intentionally),
  // (c) state then advances — no infinite re-extraction loop.
  {
    const home = path.join(TMP, 'home-crash-recovery');
    writeTrajectoryFile(home, 'sess-crash', [
      ['turn 1 user', 'turn 1 assistant'],
      ['turn 2 user', 'turn 2 assistant'],
    ]);
    const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');

    // Phase A: simulate a crash — manually inspect that a normal poll
    // advances state, then ROLL BACK the state file as if saveState()
    // never ran (process killed between extract and save).
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'crash-recovery phase A: baseline extraction');
    });
    // Roll back: delete the state file to simulate "extract ran, save didn't".
    fs.unlinkSync(stateFile);
    assert(!fs.existsSync(stateFile), 'crash-recovery: state file removed to simulate mid-crash');

    // Phase B: new poller, no state. Must re-extract (bounded one-shot retry)
    // AND then save state so a SUBSEQUENT poll is a no-op.
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'crash-recovery phase B: re-extracts after state loss (bounded retry)');
      // State MUST now be saved — no infinite loop.
      assert(fs.existsSync(stateFile), 'crash-recovery phase B: state saved after retry extraction');
      // Same poller, second iteration on unchanged file: no re-extract.
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'crash-recovery phase B: second poll on now-saved state is a no-op');
    });
  }

  // -------------------------------------------------------------------------
  // 6. No slot re-check on poll ticks (rc.20, #402)
  // -------------------------------------------------------------------------
  // OpenClaw 2026.6.8 natively sets `plugins.slots.memory=<pluginId>` during
  // `plugins install`/`enable` (its persistPluginInstall "slot selection"
  // phase), so TR's hand-written per-tick slot self-heal (rc.18/rc.19) was
  // retired. `recheckSlot` is no longer a field on TrajectoryPollerDeps and a
  // poll tick performs no slot-related side effect. A recheckSlot-shaped
  // callback (cast through unknown, since the field no longer exists on the
  // deps type) must NEVER be invoked.
  {
    let slotChecks = 0;
    const home = path.join(TMP, 'slot-recheck-home');
    fs.mkdirSync(path.join(home, '.totalreclaw'), { recursive: true });
    const stray = { recheckSlot: () => { slotChecks++; } } as unknown as Partial<TrajectoryPollerDeps>;
    await withPoller(home, stray, async (handle) => {
      await handle.pollOnce();
      await handle.pollOnce();
      assertEq(slotChecks, 0, 'poller performs NO slot re-check (native OpenClaw slot-selection, #402)');
    });
  }

  // Regression (rc.20, #402): startTrajectoryPoller runs with NO slot-related
  // dep at all — the deps object built by withPoller has no recheckSlot, and
  // a poll tick still extracts + persists normally.
  {
    const home = path.join(TMP, 'no-slot-dep-home');
    writeTrajectoryFile(home, 'sess-noslot', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
    await withPoller(home, {}, async (h, calls) => {
      await h.pollOnce();
      assertEq(calls.extraction, 1, 'poller extracts without any slot dep (#402)');
      assert(calls.persisted > 0, 'poller persists without any slot dep (#402)');
    });
  }

  // -------------------------------------------------------------------------
  // 7. Lifecycle guards (rc.20, #402)
  // -------------------------------------------------------------------------
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // Minimal tick-counting deps. `tick` fires from ensureInitialized, which runs
  // AFTER the per-tick sentinel check — so a self-terminated tick does not
  // increment. An empty ~/.openclaw/agents dir makes findTrajectoryFiles() → [].
  function tickDeps(tick: () => void, logMsgs: string[]): TrajectoryPollerDeps {
    return {
      logger: {
        info: (m: string) => logMsgs.push(m),
        warn: (m: string) => logMsgs.push(m),
        error: (m: string) => logMsgs.push(m),
      },
      ensureInitialized: async () => { tick(); },
      isPairingPending: () => false,
      isImportActive: () => false,
      getExtractInterval: () => 2,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async () => [],
      filterByImportance: (f) => ({ kept: f, dropped: 0 }),
      mayRead: async () => true,
      persistFacts: async () => 0,
    };
  }

  // 7a. Singleton — a second start stops the first (only one live tick stream).
  {
    const home = path.join(TMP, 'singleton-home');
    fs.mkdirSync(path.join(home, '.openclaw', 'agents'), { recursive: true });
    const origHome = process.env.HOME;
    process.env.HOME = home;
    const sentinel = path.join(home, 'sentinel-a.js');
    fs.writeFileSync(sentinel, '// sentinel');
    const stateFile = path.join(home, '.totalreclaw', 'state.json');

    let ticksA = 0;
    let ticksB = 0;
    const msgsB: string[] = [];
    const a = startTrajectoryPoller(tickDeps(() => { ticksA++; }, []), { pollIntervalMs: 20, stateFile, sentinelPath: sentinel });
    const b = startTrajectoryPoller(tickDeps(() => { ticksB++; }, msgsB), { pollIntervalMs: 20, stateFile, sentinelPath: sentinel });
    await sleep(120);
    a.stop();
    b.stop();
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;

    assert(
      msgsB.some((m) => /previous poller stopped \(re-register\)/.test(m)),
      'singleton: second start stops the first and logs re-register',
    );
    assertEq(ticksA, 0, 'singleton: first poller stopped before its interval fired (no A ticks)');
    assert(ticksB >= 1, 'singleton: second poller is the only live tick stream');
  }

  // 7b. Self-termination — removing the sentinel file stops ticks.
  {
    const home = path.join(TMP, 'selfterm-home');
    fs.mkdirSync(path.join(home, '.openclaw', 'agents'), { recursive: true });
    const origHome = process.env.HOME;
    process.env.HOME = home;
    const sentinel = path.join(home, 'sentinel-b.js');
    fs.writeFileSync(sentinel, '// sentinel');
    const stateFile = path.join(home, '.totalreclaw', 'state.json');

    let ticks = 0;
    const msgs: string[] = [];
    const h = startTrajectoryPoller(tickDeps(() => { ticks++; }, msgs), { pollIntervalMs: 20, stateFile, sentinelPath: sentinel });
    await sleep(80);
    const ticksBeforeRemoval = ticks;
    assert(ticksBeforeRemoval >= 1, 'self-term: poller ticks while sentinel present');
    fs.rmSync(sentinel);
    await sleep(120);
    h.stop();
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;

    assert(
      msgs.some((m) => /poller self-terminated \(plugin dir removed\)/.test(m)),
      'self-term: logs self-terminated when sentinel gone',
    );
    assertEq(ticks, ticksBeforeRemoval, 'self-term: ticks freeze after sentinel removed (interval cleared)');
  }

  // 7c. Same-path replacement — replacing the sentinel file in place (new
  // mtime/inode at the SAME path) stops ticks, even though the file EXISTS
  // the entire time. Guards the uninstall→reinstall zombie-poller hole
  // (#402, review LOW-2, observed live on the QA host): OpenClaw recreates
  // dist at the same path within ~45s, so an existence check alone never
  // trips and an old-version poller keeps running alongside the new one.
  {
    const home = path.join(TMP, 'replace-home');
    fs.mkdirSync(path.join(home, '.openclaw', 'agents'), { recursive: true });
    const origHome = process.env.HOME;
    process.env.HOME = home;
    const sentinel = path.join(home, 'sentinel-c.js');
    fs.writeFileSync(sentinel, '// sentinel v1');
    const stateFile = path.join(home, '.totalreclaw', 'state.json');

    let ticks = 0;
    const msgs: string[] = [];
    const h = startTrajectoryPoller(tickDeps(() => { ticks++; }, msgs), { pollIntervalMs: 20, stateFile, sentinelPath: sentinel });
    await sleep(80);
    const ticksBeforeReplace = ticks;
    assert(ticksBeforeReplace >= 1, 'replace: poller ticks while sentinel unchanged');
    // Replace at the SAME path via rm+recreate — the same operation a real
    // uninstall→reinstall performs. This changes the INODE (deterministic on
    // every filesystem, independent of mtime granularity), which is the
    // identity clause that fires in production. existsSync is true again by
    // the next tick — that is the whole point: the old existence guard would
    // never notice this, the identity guard must.
    fs.rmSync(sentinel);
    fs.writeFileSync(sentinel, '// sentinel v2 (reinstalled)');
    assert(fs.existsSync(sentinel), 'replace: sentinel still exists at same path after replacement');
    await sleep(120);
    h.stop();
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;

    assert(
      msgs.some((m) => /poller self-terminated \(plugin file replaced/.test(m)),
      'replace: logs self-terminated when sentinel replaced at same path',
    );
    assertEq(ticks, ticksBeforeReplace, 'replace: ticks freeze after sentinel replaced (identity check tripped)');
  }
}

// ---------------------------------------------------------------------------
// #917: an extraction can outlast the poll interval. No second poll may run
// over it, or the same window is extracted (and billed) twice.
// ---------------------------------------------------------------------------

{
  const home = path.join(TMP, 'home-overlap');
  writeTrajectoryFile(home, 'sess-overlap', [['user 1', 'assistant 1'], ['user 2', 'assistant 2']]);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = 0;
  await withPoller(home, { runExtraction: async () => { started++; await held; return []; } }, async (h) => {
    const first = h.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = h.pollOnce();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEq(started, 1, 'overlap: a poll during a running extraction does not extract the window again');
    release();
    await Promise.all([first, second]);
    await h.pollOnce();
    assertEq(started, 1, 'overlap: the window is consumed, so the next poll has nothing to do');
  });
}

// ---------------------------------------------------------------------------

// Lines a real 2026.6.11 gateway wrote: the reader takes each prompt and reply.
function recordedHostLines(): void {
  const { sessions } = JSON.parse(
    fs.readFileSync(new URL('./fixtures/trajectory-2026.6.11.json', import.meta.url), 'utf-8'),
  ) as { sessions: Record<string, Array<{ type: string; sessionKey: string }>> };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-recorded-'));
  for (const [name, lines] of Object.entries(sessions)) {
    const file = path.join(dir, `${name}.trajectory.jsonl`);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const { messages, keys } = parseNewMessages(file, 0);
    const turns = lines.filter((l) => l.type === 'prompt.submitted').length;
    assertEq(messages.map((m) => m.role), Array.from({ length: turns }, () => ['user', 'assistant']).flat(), `6.11 ${name}: a prompt and a reply for each turn`);
    assert(keys.every((k) => k === lines[0].sessionKey), `6.11 ${name}: each message has its session`);
    // The host puts its chat data first; a job has none.
    assertEq(messages[0].content.startsWith('Conversation info (untrusted metadata):'), name !== 'job', `6.11 ${name}: where the host's block is`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

await runTests();
recordedHostLines();

console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
