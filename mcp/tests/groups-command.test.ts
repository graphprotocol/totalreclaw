/**
 * #1056: `npx @totalreclaw/mcp-server groups`, the owner's way to allow a group
 * on a host without the OpenClaw plugin. Changes run in the user's own
 * terminal only.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AGENT_SHELL_MARKERS } from '../src/cli/own-terminal.js';
import { runGroups } from '../src/cli/groups.js';
import { noteSeen, readAllowed } from '../src/chat-groups/files.js';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-groups-'));
  noteSeen(dir, 'telegram:-100123', 'Family');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(args: string[], terminal: { env?: NodeJS.ProcessEnv; tty?: boolean } = {}) {
  const tty = terminal.tty ?? true;
  let out = '';
  let err = '';
  const code = runGroups({
    env: terminal.env ?? {},
    stdin: { isTTY: tty },
    stdout: { isTTY: tty },
    dir,
    args,
    print: (line) => (out += `${line}\n`),
    fail: (line) => (err += `${line}\n`),
  });
  return { code, out, err };
}

test('the list names the group with a number, anywhere', () => {
  for (const args of [[], ['list']]) {
    const r = run(args, { env: { CLAUDECODE: '1' }, tty: false });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^Memory works in direct chats\. Groups need to be allowed by the owner\.\n/);
    expect(r.out).toMatch(/1\. telegram -100123 \(first seen \d{4}-\d\d-\d\d\): off\. Name: Family/);
    expect(r.out).toContain('Scheduled jobs and heartbeats: off.');
  }
});

test('in the user\'s own terminal a group and jobs are allowed and blocked again', () => {
  expect(run(['allow', '1']).out).toContain('telegram -100123');
  expect([...readAllowed(dir).allowed]).toEqual(['telegram:-100123']);
  run(['allow', 'jobs']);
  expect(readAllowed(dir).jobs).toBe(true);
  run(['block', 'jobs']);
  run(['block', '1']);
  expect(readAllowed(dir)).toMatchObject({ jobs: false });
  expect(readAllowed(dir).allowed.size).toBe(0);
});

test.each(AGENT_SHELL_MARKERS)('nothing is changed in a shell marked with %s', (marker) => {
  for (const args of [['allow', '1'], ['allow', 'jobs'], ['block', '1'], ['remove', '1']]) {
    const r = run(args, { env: { [marker]: '' } });
    expect(r.code).toBe(1);
    expect(r.err).toContain(`the variable ${marker} says`);
    expect(r.err).toContain('nothing was changed');
  }
  expect(fs.existsSync(path.join(dir, 'groups.json'))).toBe(false);
});

test('nothing is changed through a pipe', () => {
  expect(run(['allow', '1'], { tty: false }).code).toBe(1);
  expect(fs.existsSync(path.join(dir, 'groups.json'))).toBe(false);
});

test('the server binary has the command and does not start a server for it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-groups-home-'));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home };
  const binary = path.join(__dirname, '..', 'dist', 'index.js');
  const listed = spawnSync(process.execPath, [binary, 'groups'], { env, encoding: 'utf-8', timeout: 60_000 });
  expect(listed.status).toBe(0);
  expect(listed.stdout).toContain('I have not seen a group yet.');
  const piped = spawnSync(process.execPath, [binary, 'groups', 'allow', 'telegram:-1'], {
    env,
    encoding: 'utf-8',
    timeout: 60_000,
  });
  expect(piped.status).toBe(1);
  expect(piped.stderr).toContain('only in your own terminal');
  expect(fs.existsSync(path.join(home, '.totalreclaw', 'groups.json'))).toBe(false);
  fs.rmSync(home, { recursive: true, force: true });
}, 120_000);
