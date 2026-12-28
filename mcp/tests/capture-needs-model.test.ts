/**
 * @jest-environment node
 */

/**
 * The automatic capture of OpenClaw chats moves the mark in the state file only
 * when a model has read the text (#1061): the OpenClaw plugin reads from the
 * same file. No model, a refused model, a failed call, an empty or an unreadable
 * answer are not "nothing to remember".
 *
 * The last tests start the built server (`npm run build` first).
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import os from 'node:os';
import * as path from 'path';

import { extractFacts } from '../src/extraction/extractor.js';
import {
  initLLMClient,
  MODEL_REFUSED_PAUSE_MS,
  modelRefusedStatus,
  NoAnswerError,
  resolveLLMConfig,
} from '../src/extraction/llm-client.js';
import { startTrajectoryPoller, type TrajectoryPollerDeps } from '../src/trajectory-poller.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-capture-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// No test here may reach a real provider, whatever keys the computer has: in this
// process every call fails unless a test sets its own fake, and the server gets
// an empty environment with fake addresses.
const realFetch = global.fetch;
beforeEach(() => {
  global.fetch = (async () => {
    throw new Error('a test called fetch without a fake');
  }) as typeof fetch;
});
afterEach(() => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
});

const turn = (i: number): string =>
  `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: `fact ${i}` } })}\n` +
  `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: ['ok'] } })}\n`;

/**
 * A home with one chat of four turns and a state file that another reader wrote.
 * The reader knows the chat (mark at 0): one without a mark starts at its end.
 */
function makeHome(state: (chat: string) => unknown): { home: string; chat: string; stateFile: string } {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'sessions.json'), '{}');
  const chat = path.join(sessions, 's.trajectory.jsonl');
  fs.writeFileSync(chat, [1, 2, 3, 4].map(turn).join(''));
  fs.mkdirSync(path.join(home, '.totalreclaw'), { recursive: true });
  const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ [chat]: { offset: 0, turnsAccum: 0 }, ...(state(chat) as object) }));
  // The group rule has run here before: the waiting chat is not from before it.
  fs.writeFileSync(path.join(home, '.totalreclaw', 'groups-marks.json'), JSON.stringify({ marks: {}, gateSince: 0 }));
  return { home, chat, stateFile };
}

function deps(over: Partial<TrajectoryPollerDeps>): TrajectoryPollerDeps & { seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ensureInitialized: async () => {},
    isPairingPending: () => false,
    isImportActive: () => false,
    getExtractInterval: () => 3,
    getMaxFactsPerExtraction: () => 15,
    isDedupEnabled: () => false,
    getDedupCandidates: async () => [],
    runExtraction: async (messages) => {
      seen.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
      return [];
    },
    filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
    persistFacts: async (facts) => facts.length,
    isStored: async () => false,
    ...over,
  };
}

async function pollWithHome(home: string, stateFile: string, d: TrajectoryPollerDeps): Promise<void> {
  // As in trajectory-poller-outage.test.ts: the poller asks `os.homedir()`.
  const before = os.homedir;
  (os as unknown as { homedir: () => string }).homedir = () => home;
  const poller = startTrajectoryPoller(d, { pollIntervalMs: 3_600_000, stateFile });
  try {
    await poller.pollOnce();
  } finally {
    poller.stop();
    (os as unknown as { homedir: () => string }).homedir = before;
  }
}

test('without a model the state file stays byte for byte, and a later model starts at the old mark', async () => {
  // A held window that has expired: a poll that reads the state would give it up.
  const { home, chat, stateFile } = makeHome((file) => ({
    [file]: { offset: 0, turnsAccum: 0, persistRetries: 3, waiting: { since: 1, end: 10, count: 2 } },
    '/other': { offset: 0, turnsAccum: 0 },
  }));
  const bytes = fs.readFileSync(stateFile);
  let model = false;
  const d = deps({ hasModel: () => model });
  await pollWithHome(home, stateFile, d);
  expect(d.seen).toEqual([]);
  expect(fs.readFileSync(stateFile).equals(bytes)).toBe(true);

  // A chat with a mark goes on at it; one without a mark would start at its end.
  fs.writeFileSync(stateFile, JSON.stringify({ [chat]: { offset: 0, turnsAccum: 0 } }));
  model = true;
  await pollWithHome(home, stateFile, d);
  expect(d.seen).toEqual(['fact 1', 'fact 2', 'fact 3', 'fact 4']);
  expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[chat].offset).toBe(fs.statSync(chat).size);
});

test('"no model" from the extractor is not an empty result: the window is not consumed or counted', async () => {
  const { home, chat, stateFile } = makeHome((file) => ({ [file]: { offset: 0, turnsAccum: 0 } }));
  const d = deps({
    runExtraction: async () => {
      throw new NoAnswerError('no_model');
    },
  });
  await pollWithHome(home, stateFile, d);
  await pollWithHome(home, stateFile, d);
  expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))).toEqual({ [chat]: { offset: 0, turnsAccum: 0 } });
});

test('extractFacts rejects without a model', async () => {
  // Off by its own switch, so that no key in the environment can turn it on.
  initLLMClient({ pluginConfig: { extraction: { enabled: false } } });
  const messages = [{ role: 'user', content: 'I moved to Porto last year.' }];
  await expect(extractFacts(messages, 'turn')).rejects.toMatchObject({ reason: 'no_model', counted: false });
});

// ── A model that is there but does not answer ───────────────────────────────

/** What the fake model answers: an HTTP status, or the text of a 200 reply. */
const NO_FACTS = '{"topics":[],"facts":[]}';
const UNREADABLE: Array<[string, string]> = [
  ['empty', ''],
  ['prose', 'I cannot help with that.'],
  ['a note in brackets', 'I cannot help with that [1].'],
  ['cut off after the topics', '{"topics":["a"],"facts":[{"te'],
  ['cut off after empty topics', '{"topics":[],"facts":[{"te'],
  ['no facts list', '{"error":"busy"}'],
];

const openaiReply = (content: string, extra: Record<string, unknown> = {}) => ({
  choices: [{ message: { content, ...(extra.message as object) }, finish_reason: extra.finish_reason ?? 'stop' }],
});
const useKey = (apiKey: string): void => initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey } } } });

describe('the poller with the real extractor', () => {
  let now = 0;
  let calls = 0;
  /** An HTTP status, the text of a reply, a whole reply, or no connection. */
  let answer: number | string | object = 401;
  beforeEach(() => {
    now = Date.now();
    calls = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    global.fetch = jest.fn(async () => {
      calls++;
      if (answer === 'no connection') throw new TypeError('fetch failed');
      const status = typeof answer === 'number' ? answer : 200;
      // The provider's own text must not decide: this one names other statuses.
      const body =
        typeof answer === 'number' ? '{"error":"401 and API 404: are not the status"}' : typeof answer === 'string' ? openaiReply(answer) : answer;
      return { ok: status === 200, status, json: async () => body, text: async () => String(body) };
    }) as unknown as typeof fetch;
  });
  function run() {
    const lines: string[] = [];
    const log = (m: string) => lines.push(m);
    const { home, chat, stateFile } = makeHome(() => ({ '/other': { offset: 0, turnsAccum: 0 } }));
    const d = deps({
      logger: { info: log, warn: log, error: log },
      hasModel: () => resolveLLMConfig() !== null && modelRefusedStatus() === null,
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      runExtraction: async (messages, mode) => (await extractFacts(messages, mode)) as unknown as Array<{ text: string }>,
    });
    const poll = () => pollWithHome(home, stateFile, d);
    const entry = () => JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[chat];
    return { lines, chat, stateFile, poll, entry };
  }

  test.each([401, 402, 403, 404])('HTTP %i: the mark stays, no try is counted, one call until the key changes or the pause ends', async (status) => {
    answer = status;
    useKey(`key-for-${status}`);
    const { stateFile, poll } = run();
    const bytes = fs.readFileSync(stateFile);
    await poll();
    now += 60_000;
    await poll();
    expect(calls).toBe(1);
    expect(modelRefusedStatus()).toBe(status);
    expect(fs.readFileSync(stateFile).equals(bytes)).toBe(true);

    useKey(`another-key-for-${status}`);
    await poll();
    expect(calls).toBe(2);
    now += MODEL_REFUSED_PAUSE_MS;
    await poll();
    expect(calls).toBe(3);
    expect(fs.readFileSync(stateFile).equals(bytes)).toBe(true);
  });

  const COUNTED: Array<[string, number | string | object]> = [
    ['HTTP 400', 400],
    ...UNREADABLE,
    ['content_filter', openaiReply(NO_FACTS, { finish_reason: 'content_filter' })],
    ['a refusal', openaiReply('', { message: { refusal: 'no' } })],
  ];

  test.each(COUNTED)('%s: five counted tries, then the part is given up', async (_name, reply) => {
    answer = reply;
    useKey('key');
    const { lines, chat, poll, entry } = run();
    await poll();
    expect(entry()).toMatchObject({ offset: 0, failures: 1 });
    for (let i = 2; i <= 5; i++) {
      now += 30 * 60_000;
      await poll();
    }
    expect(calls).toBe(5);
    expect(entry()).toEqual({ offset: fs.statSync(chat).size, turnsAccum: 0 });
    expect(lines.filter((l) => l.includes('giving up on'))).toHaveLength(1);
  });

  test('stop_reason refusal of the Anthropic format is no answer', async () => {
    initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'anthropic', apiKey: 'k' } } } });
    answer = { content: [{ type: 'text', text: NO_FACTS }], stop_reason: 'refusal' };
    const messages = [{ role: 'user', content: 'I moved to Porto last year.' }];
    await expect(extractFacts(messages, 'turn')).rejects.toMatchObject({ reason: 'refused', counted: true });
  });

  test.each<[string, number | string]>([['HTTP 500', 500], ['no connection', 'no connection']])(
    '%s: an outage of more than 30 minutes costs nothing, after 24 hours the part is given up',
    async (_name, reply) => {
      answer = reply;
      useKey('key');
      const { lines, chat, poll, entry } = run();
      for (let i = 0; i < 12; i++) {
        await poll();
        now += 30 * 60_000;
      }
      expect(calls).toBe(12);
      expect(entry()).toMatchObject({ offset: 0, outageRetries: 12 });
      expect(entry()).not.toHaveProperty('failures');
      now += 19 * 3_600_000;
      await poll();
      expect(entry()).toEqual({ offset: fs.statSync(chat).size, turnsAccum: 0 });
      expect(lines.filter((l) => l.includes('giving up on'))).toHaveLength(1);
    },
  );

  test('an answer without facts is read: the mark moves', async () => {
    answer = NO_FACTS;
    useKey('key');
    const { chat, poll, entry } = run();
    await poll();
    expect(entry()).toEqual({ offset: fs.statSync(chat).size, turnsAccum: 0 });
  });
});

// ── The built server ────────────────────────────────────────────────────────

async function listen(handler: (res: http.ServerResponse) => void): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v1/auth/')) {
        res.statusCode = 404; // a relay without the login routes
        return res.end('{}');
      }
      handler(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

const relayHandler = (res: http.ServerResponse) =>
  res.end(JSON.stringify({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20), free_writes_used: 0, free_writes_limit: 250 }));

/** A home of a paired server with one unread chat, and the built server started in it. */
async function startServer(relayUrl: string, env: Record<string, string> = {}) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  const { home, chat, stateFile } = makeHome(() => ({ '/other': { offset: 0, turnsAccum: 0 } }));
  // Public BIP-39 test vector.
  const bundle = core.deriveBundleFromMnemonic(`${'abandon '.repeat(11)}about`, 100n, 'local-migration', '0x' + '11'.repeat(20));
  fs.writeFileSync(path.join(home, '.totalreclaw', 'credentials.json'), JSON.stringify({ version: 2, ...JSON.parse(bundle) }), { mode: 0o600 });
  const bytes = fs.readFileSync(stateFile);
  fs.writeFileSync(path.join(home, '.openclaw', 'openclaw.json'), JSON.stringify({ agents: { defaults: { model: 'zai/glm-4.5-flash' } } }));

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js')], {
    env: { PATH: process.env.PATH ?? '', HOME: home, TOTALRECLAW_SERVER_URL: relayUrl, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const waiters = new Map<number, (m: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const own = ++id;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}: ${stderr}`)), 30_000);
      waiters.set(own, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: own, method, params })}\n`);
    });
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'capture-test', version: '0.0.0' } });
  return {
    home,
    chat,
    stateFile,
    bytes,
    stderr: () => stderr,
    status: async () =>
      JSON.parse((await request('tools/call', { name: 'totalreclaw_status', arguments: {} })).result.content[0].text),
    tool: async (name: string, args: object = {}) =>
      JSON.parse((await request('tools/call', { name, arguments: args })).result.content[0].text),
    /** The first poll runs 5 s after the start. */
    waitFor: async (pattern: RegExp, seconds = 30) => {
      for (let i = 0; i < seconds * 10 && !pattern.test(stderr); i++) await new Promise((r) => setTimeout(r, 100));
      if (!pattern.test(stderr)) throw new Error(`no ${pattern} in: ${stderr}`);
      await new Promise((r) => setTimeout(r, 500));
    },
    stop: () => child.kill('SIGKILL'),
  };
}

test('the built server without a key leaves the state alone and says so in the status', async () => {
  const relay = await listen(relayHandler);
  let asked = 0;
  const model = await listen((res) => {
    // Only model calls: something else on the computer may look at a new port.
    if (res.req.method === 'POST') asked++;
    res.end(JSON.stringify(openaiReply(NO_FACTS)));
  });
  const server = await startServer(relay.url, { ZAI_BASE_URL: model.url });
  try {
    await new Promise((r) => setTimeout(r, 8_000));
    expect(fs.readFileSync(server.stateFile).equals(server.bytes)).toBe(true);
    const off = await server.status();
    expect(off.automatic_capture).toMatchObject({ enabled: false });
    expect(off.formatted).toContain('Automatic capture of OpenClaw chats: off.');
    expect(off.formatted).toContain('No API key was found for "zai"');
    expect(server.stderr().match(/No API key was found/g)).toHaveLength(1);

    // A key that appears later is seen without a restart.
    const agent = path.join(server.home, '.openclaw', 'agents', 'main', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.writeFileSync(
      path.join(agent, 'auth-profiles.json'),
      JSON.stringify({ version: 1, profiles: { 'zai:default': { type: 'api_key', provider: 'zai', key: 'test-key-not-real' } } }),
    );
    expect(await server.status()).not.toHaveProperty('automatic_capture');

    // The next poll (one a minute) reads the chat.
    expect(asked).toBe(0);
    await server.waitFor(/0 storable facts/, 90);
    expect(asked).toBe(1);
    expect(JSON.parse(fs.readFileSync(server.stateFile, 'utf-8'))[server.chat].offset).toBe(fs.statSync(server.chat).size);

    // Without OpenClaw there is no capture to speak of.
    fs.rmSync(path.join(server.home, '.openclaw'), { recursive: true });
    expect(await server.status()).not.toHaveProperty('automatic_capture');
  } finally {
    server.stop();
    relay.close();
    model.close();
  }
}, 150_000);

test('the status says when OpenClaw writes no session files the capture can read', async () => {
  const relay = await listen(relayHandler);
  const server = await startServer(relay.url, { ZAI_API_KEY: 'test-key-not-real', ZAI_BASE_URL: 'http://127.0.0.1:1' });
  try {
    // A chat file of today: nothing to say.
    expect(await server.status()).not.toHaveProperty('automatic_capture');

    // Only files that an older OpenClaw left behind.
    const before = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(server.chat, before, before);
    const old = await server.status();
    expect(old.automatic_capture).toMatchObject({ session_files: 'old' });
    expect(old.formatted).toContain('If you chatted with OpenClaw since then, those chats were not captured.');
    expect(old.formatted).toContain('newer OpenClaw versions (2026.9.2 and later) do not write them');
    expect(old.formatted).toContain('@totalreclaw/totalreclaw');

    // No file at all, as on a newer OpenClaw.
    fs.rmSync(server.chat);
    const none = await server.status();
    expect(none.automatic_capture).toMatchObject({ session_files: 'none' });
    expect(none.formatted).toContain('Automatic capture of OpenClaw chats: no recent chat file to read.');
  } finally {
    server.stop();
    relay.close();
  }
}, 90_000);

test.each<[string, number | string]>([['HTTP 401', 401], ['HTTP 402', 402], ['HTTP 403', 403], ['HTTP 404', 404], ['HTTP 400', 400], UNREADABLE[0], UNREADABLE[3]])(
  'the built server, model answers %s: the chat is not marked as read',
  async (_name, reply) => {
    const relay = await listen(relayHandler);
    const model = await listen((res) => {
      if (typeof reply === 'number') res.statusCode = reply;
      res.end(typeof reply === 'number' ? '{"error":{"message":"refused"}}' : JSON.stringify(openaiReply(reply)));
    });
    const refused = typeof reply === 'number' && reply >= 401;
    const server = await startServer(relay.url, { ZAI_API_KEY: 'test-key-not-real', ZAI_BASE_URL: model.url });
    try {
      await server.waitFor(refused ? /chatCompletion threw/ : /attempt 1\/5/);
      if (refused) {
        expect(fs.readFileSync(server.stateFile).equals(server.bytes)).toBe(true);
        const status = await server.status();
        expect(status.automatic_capture.reason).toContain(`(HTTP ${reply})`);
      } else {
        expect(JSON.parse(fs.readFileSync(server.stateFile, 'utf-8'))[server.chat]).toMatchObject({ offset: 0, failures: 1 });
        const status = await server.status();
        expect(status.automatic_capture).toMatchObject({ enabled: true });
        expect(status.formatted).toContain('Last failure:');
      }
    } finally {
      server.stop();
      relay.close();
      model.close();
    }
  },
  90_000,
);

test('the status names skipped groups and says that jobs are not saved', async () => {
  const relay = await listen(relayHandler);
  const server = await startServer(relay.url, { ZAI_API_KEY: 'test-key-not-real', ZAI_BASE_URL: 'http://127.0.0.1:1' });
  try {
    const started = { sessionKey: 'agent:main:telegram:direct:1', type: 'session.started', data: { trigger: 'cron' } };
    fs.writeFileSync(server.chat, `${JSON.stringify(started)}\n${fs.readFileSync(server.chat, 'utf-8')}`);
    fs.writeFileSync(
      path.join(server.home, '.totalreclaw', 'groups-seen.json'),
      JSON.stringify({ seen: [{ id: 'telegram:-100', name: 'Family', n: 1 }], next: 2 }),
    );
    await server.waitFor(/memory is off for this chat/);
    const status = await server.status();
    expect(status.groups_not_saved).toEqual([{ id: 'telegram:-100', name: 'Family' }]);
    expect(status.automatic_capture).toMatchObject({ enabled: true, not_saved: expect.stringContaining('groups allow jobs') });
    expect(status.formatted).toContain('are not saved');
  } finally {
    server.stop();
    relay.close();
  }
}, 60_000);

test('the status says how many captured memories wait, and until when', async () => {
  const relay = await listen(relayHandler);
  const server = await startServer(relay.url, { ZAI_API_KEY: 'test-key-not-real', ZAI_BASE_URL: 'http://127.0.0.1:1' });
  try {
    const since = Date.parse('2030-01-01T00:00:00.000Z');
    fs.writeFileSync(server.stateFile, JSON.stringify({ '/nowhere': { offset: 0, waiting: { since, end: 1, count: 3 } } }));
    const status = await server.status();
    expect(status.automatic_capture.not_saved).toContain('3 captured memories wait');
    expect(status.automatic_capture.not_saved).toContain('2030-01-02T00:00:00.000Z');
  } finally {
    server.stop();
    relay.close();
  }
}, 60_000);

test('the status says when the marks file of the group rule cannot be used', async () => {
  const relay = await listen(relayHandler);
  const server = await startServer(relay.url, { ZAI_API_KEY: 'test-key-not-real', ZAI_BASE_URL: 'http://127.0.0.1:1' });
  try {
    // A folder where the file should be: it can neither be read nor written.
    const marks = path.join(server.home, '.totalreclaw', 'groups-marks.json');
    fs.rmSync(marks);
    fs.mkdirSync(marks);
    await server.waitFor(/groups-marks\.json cannot be read or written/);
    const status = await server.status();
    expect(status.automatic_capture.not_saved).toContain('groups-marks.json');
    expect(status.formatted).toContain('Nothing is captured');
    expect(fs.readFileSync(server.stateFile).equals(server.bytes)).toBe(true);
  } finally {
    server.stop();
    relay.close();
  }
}, 60_000);

test('import on the managed service names what works, not self-hosted mode', async () => {
  const relay = await listen(relayHandler);
  const server = await startServer(relay.url);
  try {
    const said = async (name: string, args: object) => String((await server.tool(name, args)).error);
    const imported = await said('totalreclaw_import_from', { source: 'mem0' });
    expect(imported).toContain('Hermes and the OpenClaw plugin import with a Pro plan');
    expect(await said('totalreclaw_import_batch', { source: 'gemini' })).toBe(imported);
    // Our own export files are read here; anything else is not.
    const file = require('node:path').join(require('node:os').tmpdir(), `tr-not-an-export-${process.pid}.md`);
    require('node:fs').writeFileSync(file, '# Memories');
    const restored = await said('totalreclaw_import', { path: file });
    require('node:fs').rmSync(file);
    expect(restored).toBe('not_json');
    for (const text of [imported, restored]) expect(text).not.toMatch(/self-hosted/i);
  } finally {
    server.stop();
    relay.close();
  }
}, 60_000);
