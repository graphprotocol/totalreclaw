/**
 * @jest-environment node
 */

/**
 * The automatic capture of OpenClaw chats runs only when a model is
 * configured (#1061). Without one it must not move the mark in the state file:
 * the OpenClaw plugin reads from the same file.
 *
 * The last test starts the built server (`npm run build` first).
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import os from 'node:os';
import * as path from 'path';

import { extractFacts } from '../src/extraction/extractor.js';
import { initLLMClient, LLMNotConfiguredError } from '../src/extraction/llm-client.js';
import { startTrajectoryPoller, type TrajectoryPollerDeps } from '../src/trajectory-poller.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-capture-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const turn = (i: number): string =>
  `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', data: { prompt: `fact ${i}` } })}\n` +
  `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: ['ok'] } })}\n`;

/** A home with one chat of four turns and a state file that another reader wrote. */
function makeHome(state: (chat: string) => unknown): { home: string; chat: string; stateFile: string } {
  const home = fs.mkdtempSync(path.join(root, 'home-'));
  const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'sessions.json'), '{}');
  const chat = path.join(sessions, 's.trajectory.jsonl');
  fs.writeFileSync(chat, [1, 2, 3, 4].map(turn).join(''));
  fs.mkdirSync(path.join(home, '.totalreclaw'), { recursive: true });
  const stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state(chat)));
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
      throw new LLMNotConfiguredError();
    },
  });
  await pollWithHome(home, stateFile, d);
  await pollWithHome(home, stateFile, d);
  expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))).toEqual({ [chat]: { offset: 0, turnsAccum: 0 } });
});

test('extractFacts rejects without a model', async () => {
  initLLMClient({});
  const messages = [{ role: 'user', content: 'I moved to Porto last year.' }];
  await expect(extractFacts(messages, 'turn')).rejects.toBeInstanceOf(LLMNotConfiguredError);
});

test('the built server without a key leaves the state alone and says so in the status', async () => {
  const entry = path.join(__dirname, '..', 'dist', 'index.js');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  const relay = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '22'.repeat(20), free_writes_used: 0, free_writes_limit: 250 }));
    });
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', () => resolve()));
  const url = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;

  const { home, stateFile } = makeHome(() => ({ '/other': { offset: 0, turnsAccum: 0 } }));
  // Public BIP-39 test vector.
  const bundle = core.deriveBundleFromMnemonic(`${'abandon '.repeat(11)}about`, 100n, 'local-migration', '0x' + '11'.repeat(20));
  fs.writeFileSync(path.join(home, '.totalreclaw', 'credentials.json'), JSON.stringify({ version: 2, ...JSON.parse(bundle) }), { mode: 0o600 });
  const bytes = fs.readFileSync(stateFile);

  const child = spawn(process.execPath, [entry], {
    env: { PATH: process.env.PATH ?? '', HOME: home, TOTALRECLAW_SERVER_URL: url },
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
  const status = async () =>
    JSON.parse((await request('tools/call', { name: 'totalreclaw_status', arguments: {} })).result.content[0].text);

  try {
    await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'capture-test', version: '0.0.0' } });
    // The first poll runs 5 s after the start.
    await new Promise((r) => setTimeout(r, 8_000));
    expect(fs.readFileSync(stateFile).equals(bytes)).toBe(true);
    const off = await status();
    expect(off.automatic_capture).toMatchObject({ enabled: false });
    expect(off.formatted).toContain('The automatic capture runs only when a model is configured');
    expect(stderr.match(/not configured/g)).toHaveLength(1);

    // A key that appears later is seen without a restart.
    const agent = path.join(home, '.openclaw', 'agents', 'main', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.writeFileSync(
      path.join(agent, 'auth-profiles.json'),
      JSON.stringify({ version: 1, profiles: { 'openai:default': { type: 'api_key', provider: 'openai', key: 'test-key-not-real' } } }),
    );
    expect(await status()).not.toHaveProperty('automatic_capture');
  } finally {
    child.kill('SIGKILL');
    relay.close();
  }
}, 90_000);
