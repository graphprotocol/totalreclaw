/**
 * @jest-environment node
 *
 * `show-phrase` prints the recovery phrase, so it runs in the user's own
 * terminal only (#984). Uses the public BIP-39 test vector. The last test
 * needs `npm run build`.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AGENT_SHELL_MARKERS, showPhrase } from '../src/cli/show-phrase.js';

const PHRASE = `${'abandon '.repeat(11)}about`;
const TTY = { isTTY: true };

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-show-phrase-'));
const credentialsPath = path.join(home, '.totalreclaw', 'credentials.json');
beforeAll(() => {
  fs.mkdirSync(path.dirname(credentialsPath));
  fs.writeFileSync(credentialsPath, JSON.stringify({ mnemonic: PHRASE }));
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

function run(env: NodeJS.ProcessEnv, stdin: { isTTY?: boolean }, stdout: { isTTY?: boolean }, file = credentialsPath) {
  let out = '';
  let err = '';
  const code = showPhrase({
    env,
    stdin,
    stdout,
    credentialsPath: file,
    print: (line) => (out += `${line}\n`),
    fail: (line) => (err += `${line}\n`),
  });
  return { code, out, err };
}

test('a normal terminal prints the phrase', () => {
  expect(run({ TERM: 'xterm' }, TTY, TTY)).toEqual({ code: 0, out: `${PHRASE}\n`, err: '' });
});

test.each([
  ['stdout is piped', TTY, {}],
  ['stdin is not a terminal', {}, TTY],
  ['there is no terminal', {}, {}],
])('refused when %s', (_what, stdin, stdout) => {
  const r = run({}, stdin, stdout);
  expect(r.code).toBe(1);
  expect(r.out).toBe('');
  expect(r.err).toMatch(/show-phrase works only in your own terminal: input or output is not a terminal/);
  expect(r.err).toMatch(/opened yourself/);
  expect(r.err).not.toContain('abandon');
});

test.each([...AGENT_SHELL_MARKERS])('refused in a shell marked %s, also with a terminal', (marker) => {
  for (const value of ['1', '']) {
    const r = run({ [marker]: value }, TTY, TTY);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toMatch(/show-phrase works only in your own terminal: a coding agent or OpenClaw started this shell/);
    expect(r.err).not.toContain('abandon');
  }
});

test('the list holds the shells of the agents the server runs under', () => {
  expect(AGENT_SHELL_MARKERS).toEqual(expect.arrayContaining(['OPENCLAW_SHELL', 'CLAUDECODE']));
});

test('a refused run does not read the file', () => {
  const r = run({}, {}, {}, path.join(home, 'nothing-here.json'));
  expect(r.err).not.toContain('nothing-here');
});

test('no file and no phrase in the file are still reported', () => {
  expect(run({}, TTY, TTY, path.join(home, 'none.json')).err).toMatch(/No credentials found/);
  const empty = path.join(home, 'empty.json');
  fs.writeFileSync(empty, '{}');
  expect(run({}, TTY, TTY, empty)).toMatchObject({ code: 1, out: '' });
});

test('the built command with a piped output prints nothing of the phrase and exits 1', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', 'index.js'), 'show-phrase'], {
    env: { PATH: process.env.PATH ?? '', HOME: home },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  expect(r.status).toBe(1);
  expect(r.stdout).toBe('');
  expect(r.stderr).toMatch(/works only in your own terminal/);
  expect(r.stderr).not.toContain('abandon');
}, 90_000);
