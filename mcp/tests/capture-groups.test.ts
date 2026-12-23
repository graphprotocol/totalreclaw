/**
 * @jest-environment node
 */

/**
 * The group rule in the reader of the session files: memory works in direct
 * chats, groups need to be allowed by the owner. The decision itself has its
 * own tests in the plugin; here it is what the reader reads for it from disk.
 */

import * as fs from 'fs';
import os from 'node:os';
import * as path from 'path';

import { startTrajectoryPoller, type ExtractedFactLike, type TrajectoryPollerDeps } from '../src/trajectory-poller.js';

const DIRECT = 'agent:main:telegram:direct:55';
const GROUP = 'agent:main:telegram:group:-100';
const MAIN = 'agent:main:main';

let home: string;
let stateFile: string;
let sessions: string;
let read: string[];
let written: string[];
let refuse: boolean;
let handle: ReturnType<typeof startTrajectoryPoller>;
const origHomedir = os.homedir;

const store = (entries: unknown) => fs.writeFileSync(path.join(sessions, 'sessions.json'), JSON.stringify(entries));
const groups = (body: unknown) => fs.writeFileSync(path.join(home, '.totalreclaw', 'groups.json'), JSON.stringify(body));
const stored = (file: string) => JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[file];

/** Append one turn to the chat `id`, as a run of the host records it. */
function turn(id: string, sessionKey: string | undefined, text: string, started: object = {}): string {
  const file = path.join(sessions, `${id}.trajectory.jsonl`);
  const line = (type: string, data: object) =>
    `${JSON.stringify({ type, ts: new Date().toISOString(), runId: text, sessionKey, data })}\n`;
  fs.appendFileSync(
    file,
    line('session.started', started) +
      line('prompt.submitted', { prompt: text }) +
      line('model.completed', { assistantTexts: ['ok'] }),
  );
  return file;
}

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-groups-'));
  stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.mkdirSync(path.join(home, '.totalreclaw'));
  store({});
  (os as unknown as { homedir: () => string }).homedir = () => home;
  read = [];
  written = [];
  refuse = false;
  const deps: TrajectoryPollerDeps = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ensureInitialized: async () => {},
    isPairingPending: () => false,
    isImportActive: () => false,
    getExtractInterval: () => 1,
    getMaxFactsPerExtraction: () => 10,
    isDedupEnabled: () => false,
    getDedupCandidates: async () => [],
    runExtraction: async (messages) => {
      const said = messages.filter((m) => m.role === 'user').map((m) => m.content);
      read.push(...said);
      return said.map((text) => ({ text, type: 'claim', importance: 8 }) as ExtractedFactLike);
    },
    filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
    persistFacts: async (facts) => {
      if (refuse) throw new Error('not stored');
      written.push(...facts.map((f) => f.text));
      return facts.length;
    },
    isStored: async () => false,
  };
  handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
  await handle.pollOnce(); // the start: chats from here on are new ones
  await new Promise((resolve) => setTimeout(resolve, 5));
});
afterEach(() => {
  handle.stop();
  (os as unknown as { homedir: () => string }).homedir = origHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

/** One extraction per poll. */
const polls = async (count = 4) => {
  for (let i = 0; i < count; i++) await handle.pollOnce();
};

it('a direct chat is read; a group is not, and is not read later when it is allowed', async () => {
  turn('direct', DIRECT, 'in the direct chat');
  const group = turn('group', GROUP, 'in the group');
  await polls();
  expect(read).toEqual(['in the direct chat']);
  expect(stored(group).offset).toBe(fs.statSync(group).size);

  groups({ allowed: ['telegram:-100'] });
  turn('group', GROUP, 'after it was allowed');
  await polls();
  expect(read).toEqual(['in the direct chat', 'after it was allowed']);
});

it('a line that names no session is not read', async () => {
  const file = turn('bare', undefined, 'said somewhere');
  await polls();
  expect(read).toEqual([]);
  expect(stored(file).offset).toBe(fs.statSync(file).size);
});

it('a main session that ever was a group is not read', async () => {
  // 2026.6.11: a direct message changes `origin` only.
  store({ [MAIN]: { chatType: 'group', groupId: '-100', channel: 'telegram', origin: { chatType: 'direct' } } });
  turn('main', MAIN, 'said after a group message');
  await polls();
  expect(read).toEqual([]);
});

it('a session that the plugin marked with a group is not read', async () => {
  fs.writeFileSync(
    path.join(home, '.totalreclaw', 'groups-marks.json'),
    JSON.stringify({ marks: { [MAIN]: ['telegram:-100'] } }),
  );
  turn('main', MAIN, 'said in a merged session');
  await polls();
  expect(read).toEqual([]);
});

it.each([
  ['is missing', () => fs.rmSync(path.join(sessions, 'sessions.json'))],
  ['is damaged', () => fs.writeFileSync(path.join(sessions, 'sessions.json'), '{"a":')],
])('while the session store %s the chat waits, and is read when it is back', async (_what, broken) => {
  broken();
  const file = turn('direct', DIRECT, 'waits');
  await polls();
  expect(read).toEqual([]);
  expect(stored(file).offset).toBe(0);
  store({});
  await polls();
  expect(read).toEqual(['waits']);
});

it('a job or heartbeat run is read only when the owner allows jobs', async () => {
  turn('main', MAIN, 'from a job', { trigger: 'cron' });
  turn('beat', MAIN, 'from a wake-up', { messageProvider: 'heartbeat' });
  await polls();
  expect(read).toEqual([]);
  groups({ allowed: [], jobs: true });
  turn('next', MAIN, 'from an allowed job', { trigger: 'cron' });
  await polls();
  expect(read).toEqual(['from an allowed job']);
});

it('a question from another session and its answer are not read', async () => {
  turn('direct', DIRECT, '[Inter-session message] sourceTool=sessions_send\nwhat did they say');
  turn('direct', DIRECT, 'my own words');
  await polls();
  expect(read).toEqual(['my own words']);
});

it('facts that wait for a write are dropped when their group is blocked', async () => {
  groups({ allowed: ['telegram:-100'] });
  refuse = true;
  const file = turn('group', GROUP, 'held for the group');
  await polls(1);
  expect(read).toEqual(['held for the group']);
  groups({ allowed: [] });
  refuse = false;
  handle.marks()![file].retryAt = 1;
  await polls(2);
  expect(written).toEqual([]);
  expect(stored(file)).toMatchObject({ offset: fs.statSync(file).size, turnsAccum: 0 });
  expect(stored(file).waiting).toBeUndefined();
});
