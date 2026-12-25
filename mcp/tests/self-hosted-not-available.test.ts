/**
 * Self-hosted mode is not available yet (#951). With TOTALRECLAW_SELF_HOSTED
 * set, the built server starts, answers every tool with one message, and does
 * nothing else. Public BIP-39 test vector.
 */
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { TOOL_MANIFEST } from '../src/dispatch';
import { SELF_HOSTED_MESSAGE, isSelfHostedRequested } from '../src/self-hosted';

const DIST = path.join(__dirname, '..', 'dist');
const PROBE = path.join(__dirname, 'helpers', 'process-probe.cjs');
const PHRASE = `${'abandon '.repeat(11)}about`;

let home: string;
let probe: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-951-'));
  probe = `${home}.probe`;
  fs.writeFileSync(probe, '');
  const sessions = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 's1.trajectory.jsonl'), '{}\n');
  fs.mkdirSync(path.join(home, '.totalreclaw'));
  fs.writeFileSync(path.join(home, '.totalreclaw', 'credentials.json'), JSON.stringify({ mnemonic: PHRASE }));
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(probe, { force: true });
});

const env = (extra: Record<string, string>) => ({
  PATH: process.env.PATH ?? '',
  HOME: home,
  TR_PROBE: probe,
  TOTALRECLAW_SERVER_URL: 'http://relay.test',
  TOTALRECLAW_PAIR_RELAY_URL: 'ws://127.0.0.1:9',
  ...extra,
});
const seen = () => fs.readFileSync(probe, 'utf8').split('\n').filter(Boolean);
const files = () =>
  (fs.readdirSync(home, { recursive: true }) as string[])
    .map((f) => path.join(home, f))
    .filter((f) => fs.statSync(f).isFile())
    .map((f) => `${f} ${fs.statSync(f).mtimeMs}`)
    .sort();

async function startServer(extra: Record<string, string>) {
  const child = spawn(process.execPath, ['-r', PROBE, path.join(DIST, 'index.js')], { env: env(extra), cwd: home });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const waiters = new Map<number, (m: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (buffer + chunk.toString('utf8')).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const own = ++id;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}: ${stderr}`)), 30_000);
      waiters.set(own, (m) => {
        clearTimeout(timer);
        resolve(m.result);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: own, method, params })}\n`);
    });
  await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  return { request, stderr: () => stderr, stop: () => child.kill() };
}

test.each([
  ['true', true], ['TRUE', true], [' true ', true], ['1', true], ['yes', true], ['on', true],
  ['enabled', true], ['y', true], ['t', true], ['self-hosted', true],
  ['false', false], ['0', false], ['no', false], ['OFF', false], [' ', false], ['', false], [undefined, false],
])('TOTALRECLAW_SELF_HOSTED=%p', (value, expected) => {
  expect(isSelfHostedRequested({ TOTALRECLAW_SELF_HOSTED: value })).toBe(expected);
});

test.each([
  ['a credentials file', {}],
  ['a phrase in the environment', { TOTALRECLAW_RECOVERY_PHRASE: PHRASE }],
])('built server with %s: every tool gives the message, and nothing else happens', async (_name, extra) => {
  const before = files();
  const server = await startServer({ TOTALRECLAW_SELF_HOSTED: 'true', ...extra });
  try {
    const { tools } = await server.request('tools/list');
    expect(tools.map((t: any) => t.name)).toEqual(TOOL_MANIFEST.map((t) => t.name));
    for (const name of [...tools.map((t: any) => t.name), 'totalreclaw_setup', 'no_such_tool']) {
      const result = await server.request('tools/call', { name, arguments: { query: 'x', fact: 'x', memory_id: 'x' } });
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({ error: 'self_hosted_not_available', message: SELF_HOSTED_MESSAGE });
    }
    const context = await server.request('resources/read', { uri: 'memory://context/summary' });
    expect(context.contents[0].text).toContain(SELF_HOSTED_MESSAGE);
    expect(server.stderr()).toContain(SELF_HOSTED_MESSAGE);
    expect(server.stderr()).not.toContain('trajectory-poller');
    expect(seen()).toEqual([]);
    expect(files()).toEqual(before);
  } finally {
    server.stop();
  }
}, 60_000);

test('built server without the variable: the probe sees files, keys and requests', async () => {
  const server = await startServer({});
  try {
    const result = await server.request('tools/call', { name: 'totalreclaw_status', arguments: {} });
    expect(result.content[0].text).not.toContain('self_hosted');
    expect(server.stderr()).toContain('trajectory-poller');
    for (const kind of ['file ', 'derive ', 'request relay.test/v1/register']) {
      expect(seen().some((line) => line.startsWith(kind))).toBe(true);
    }
  } finally {
    server.stop();
  }
}, 60_000);

test.each([['cli/setup.js', []], ['index.js', ['setup']]])('built %s %p stops with the message', (entry, args) => {
  const before = files();
  const run = spawnSync(process.execPath, ['-r', PROBE, path.join(DIST, entry), ...args], {
    env: env({ TOTALRECLAW_SELF_HOSTED: 'true' }), cwd: home, input: '', encoding: 'utf8', timeout: 30_000,
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(SELF_HOSTED_MESSAGE);
  expect(seen()).toEqual([]);
  expect(files()).toEqual(before);
}, 60_000);
