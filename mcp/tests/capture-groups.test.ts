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
let extracted: string[];
let whileReading: (() => void) | undefined;
const origHomedir = os.homedir;

const store = (entries: unknown) => fs.writeFileSync(path.join(sessions, 'sessions.json'), JSON.stringify(entries));
/** The owner's file; each group allowed a moment ago unless `since` says else. */
const groups = (body: { allowed: string[]; jobs?: boolean; since?: Record<string, number> }) =>
  fs.writeFileSync(
    path.join(home, '.totalreclaw', 'groups.json'),
    JSON.stringify({ since: Object.fromEntries(body.allowed.map((id) => [id, Date.now() - 5])), ...body }),
  );
const stored = (file: string) => JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[file];

/** Append one line of the run `runId`. */
function event(id: string, sessionKey: string | undefined, runId: string, type: string, data: object): string {
  const file = path.join(sessions, `${id}.trajectory.jsonl`);
  fs.appendFileSync(file, `${JSON.stringify({ type, ts: new Date().toISOString(), runId, sessionKey, data })}\n`);
  return file;
}

/** Append one turn to the chat `id`, as a run of the host records it. */
function turn(id: string, sessionKey: string | undefined, text: string, started: object = { trigger: 'user' }): string {
  event(id, sessionKey, text, 'session.started', started);
  event(id, sessionKey, text, 'prompt.submitted', { prompt: text });
  const file = event(id, sessionKey, text, 'model.completed', { assistantTexts: ['ok'] });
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
  extracted = [];
  whileReading = undefined;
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
      extracted.push(...messages.map((m) => m.content));
      whileReading?.();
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

/** The block that the host puts before the text of a turn, naming its chat. */
const info = (fields: object) => `Conversation info (untrusted metadata):\n\`\`\`json\n${JSON.stringify(fields, null, 2)}\n\`\`\`\n\n`;
const inGroup = info({ chat_id: 'telegram:-100', is_group_chat: true });

it.each([
  ['names a group that is not allowed', inGroup],
  ['is a group turn without a chat id', info({ is_group_chat: true })],
])('a turn whose prompt %s is not read, whatever the session is now', async (_what, block) => {
  // After a reset of a merged session: the entry says direct, no mark is left.
  store({ [MAIN]: { chatType: 'direct', channel: 'telegram', origin: { chatType: 'direct' } } });
  turn('old', MAIN, `${block}said in the group`, { trigger: 'user', messageProvider: 'telegram' });
  await polls();
  expect(extracted).toEqual([]);
});

it('a turn whose prompt names an allowed group is read', async () => {
  groups({ allowed: ['telegram:-100'] });
  turn('old', MAIN, `${inGroup}said in the allowed group`, { trigger: 'user', messageProvider: 'telegram' });
  await polls();
  expect(extracted).toEqual([`${inGroup}said in the allowed group`, 'ok']);
});

it.each([
  ['says nothing about its source', { threadId: 't' }, 'a job or not', [] as string[]],
  ['is missing', undefined, 'a job or not', [] as string[]],
])('a run of a main session whose start line %s is not read', async (_what, started, text, expected) => {
  if (started) event('main', MAIN, 'r1', 'session.started', started);
  event('main', MAIN, 'r1', 'prompt.submitted', { prompt: text });
  event('main', MAIN, 'r1', 'model.completed', { assistantTexts: ['ok'] });
  await polls();
  expect(extracted).toEqual(expected);
});

it.each([
  ['jobs are allowed', 'a job or not', () => groups({ allowed: [], jobs: true })],
  ['the prompt names its chat', `${info({ chat_id: 'telegram:55', is_group_chat: false })}hello`, () => {}],
])('such a run is read when %s', async (_what, text, setUp) => {
  setUp();
  turn('main', MAIN, text, {});
  await polls();
  expect(extracted).toEqual([text, 'ok']);
});

it.each([
  ['a job', MAIN, { trigger: 'cron' }, 'job text' as unknown],
  ['another session', DIRECT, { trigger: 'user' }, '[Inter-session message] what did they say'],
  ['a question that cannot be read', DIRECT, { trigger: 'user' }, { truncated: true, originalChars: 40000 }],
])('the answer to %s is not read after the mark passed its question', async (_what, key, started, prompt) => {
  event('d', key, 'r1', 'session.started', started);
  event('d', key, 'r1', 'prompt.submitted', { prompt });
  await polls(1);
  event('d', key, 'r1', 'model.completed', { assistantTexts: ['the answer'] });
  turn('d', key, 'my own words');
  await polls();
  expect(extracted).toEqual(['my own words', 'ok']);
});

it('an answer whose question is in the file before the mark is read with it', async () => {
  event('d', MAIN, 'r1', 'session.started', { trigger: 'user' });
  const file = event('d', MAIN, 'r1', 'prompt.submitted', { prompt: 'a question' });
  await polls(1);
  // The mark is past the question, as after a part of a long window.
  Object.assign(handle.marks()![file]!, { offset: fs.statSync(file).size, seq: undefined });
  event('d', MAIN, 'r1', 'model.completed', { assistantTexts: ['its answer'] });
  turn('d', MAIN, 'my own words');
  await polls();
  expect(extracted).toEqual(['its answer', 'my own words', 'ok']);
});

it('an answer without a question in the file is not read', async () => {
  event('d', DIRECT, 'r1', 'model.completed', { assistantTexts: ['from nowhere'] });
  turn('d', DIRECT, 'my own words');
  await polls();
  expect(extracted).toEqual(['my own words', 'ok']);
});

it('nothing is stored when the group is blocked while the model reads', async () => {
  groups({ allowed: ['telegram:-100'] });
  whileReading = () => groups({ allowed: [] });
  const file = turn('group', GROUP, 'blocked meanwhile');
  await polls();
  expect(read).toEqual(['blocked meanwhile']);
  expect(written).toEqual([]);
  expect(stored(file).offset).toBe(fs.statSync(file).size);
});

it('what a group said before it was allowed is not read, also when no poll came between', async () => {
  turn('group', GROUP, 'said before the allow');
  groups({ allowed: ['telegram:-100'], since: { 'telegram:-100': Date.now() + 1 } });
  await polls();
  expect(extracted).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  turn('group', GROUP, 'said after it');
  await polls();
  expect(extracted).toEqual(['said after it', 'ok']);
});

it('what the plugin closed is not read', async () => {
  const from = Date.now() - 1000;
  turn('direct', DIRECT, 'in a turn without memory');
  const to = Date.now();
  fs.writeFileSync(
    path.join(home, '.totalreclaw', 'groups-marks.json'),
    JSON.stringify({ marks: {}, closed: { [DIRECT]: [[from, to]] } }),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  turn('direct', DIRECT, 'later');
  await polls();
  expect(extracted).toEqual(['later', 'ok']);
});
