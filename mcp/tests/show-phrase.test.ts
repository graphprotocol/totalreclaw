/**
 * @jest-environment node
 *
 * `show-phrase` and `setup` print the recovery phrase, so they run in the user's
 * own terminal only (#984). Uses the public BIP-39 test vector. The tests of the
 * built commands need `npm run build`.
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { AGENT_SHELL_MARKERS } from '../src/cli/own-terminal.js';
import { runSetup } from '../src/cli/setup.js';
import { showPhrase } from '../src/cli/show-phrase.js';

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
  expect(r.err).toMatch(/opened yourself and do not pipe it.*PowerShell or Windows Terminal/);
  expect(r.err).not.toContain('abandon');
});

test.each([...AGENT_SHELL_MARKERS])('refused in a shell marked %s, also with a terminal', (marker) => {
  for (const value of ['1', '']) {
    const r = run({ [marker]: value }, TTY, TTY);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toContain(
      `show-phrase works only in your own terminal: the variable ${marker} says that a coding agent or OpenClaw started this shell`,
    );
    expect(r.err).toMatch(/outside that program/);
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

const fileWith = (name: string, content: string) => {
  const file = path.join(home, name);
  fs.writeFileSync(file, content);
  return file;
};

test.each([
  ['a keychain marker', { mnemonic: '__keychain__:v1:0x1111111111111111111111111111111111111111' }, /system keychain/],
  ['a version 2 file', { version: 2, account: {} }, /does not hold your recovery phrase.*Only your own copy/],
  ['a version 2 file in the keychain', { version: 2, keychain_wrapped: true }, /does not hold your recovery phrase: your computer's system keychain holds keys/],
  ['no phrase', { userId: 'u', salt: 's' }, /holds no recovery phrase\. Only your own copy/],
])('%s: says where the phrase is, and never to run setup again', (_what, content, said) => {
  const r = run({}, TTY, TTY, fileWith('other.json', JSON.stringify(content)));
  expect(r).toMatchObject({ code: 1, out: '' });
  expect(r.err).toMatch(said);
  expect(r.err).not.toMatch(/setup|__keychain__|0x1111/i);
});

test('the older field name of the phrase is read', () => {
  expect(run({}, TTY, TTY, fileWith('alias.json', JSON.stringify({ recovery_phrase: PHRASE }))).out).toBe(`${PHRASE}\n`);
});

test('no file, a damaged file and a file without read right: each says so, none says to run setup', () => {
  const missing = run({}, TTY, TTY, path.join(home, 'none.json'));
  expect(missing).toMatchObject({ code: 1, out: '' });
  expect(missing.err).toMatch(/no credentials file.*TOTALRECLAW_RECOVERY_PHRASE.*totalreclaw_pair/);
  const locked = fileWith('locked.json', JSON.stringify({ mnemonic: PHRASE }));
  fs.chmodSync(locked, 0o000);
  // root reads it anyway
  const unreadable = process.getuid?.() === 0 ? [] : [locked];
  for (const file of [fileWith('damaged.json', `{"mnemonic":"${PHRASE}"`), ...unreadable]) {
    const r = run({}, TTY, TTY, file);
    expect(r).toMatchObject({ code: 1, out: '' });
    expect(r.err).toMatch(/cannot be read.*keep a copy of the file first/);
    expect(r.err).not.toContain('abandon');
    expect(r.err).not.toMatch(/setup/i);
  }
  expect(missing.err).not.toMatch(/setup/i);
});

// `script` (util-linux) gives the command a real terminal.
const withScript = process.platform === 'linux' && spawnSync('script', ['--version']).status === 0;
(withScript ? test : test.skip)('the built command in a real terminal prints the phrase on stdout and exits 0', () => {
  const errors = path.join(home, 'stderr.log');
  const command = `'${process.execPath}' '${path.join(__dirname, '..', 'dist', 'index.js')}' show-phrase 2>'${errors}'`;
  const r = spawnSync('script', ['-qec', command, '/dev/null'], {
    env: { PATH: process.env.PATH ?? '', HOME: home },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  expect(r.status).toBe(0);
  expect(r.stdout.replace(/\r/g, '')).toBe(`${PHRASE}\n`);
  expect(fs.readFileSync(errors, 'utf-8')).not.toContain('abandon');
}, 90_000);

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

describe('setup', () => {
  test.each([
    ['stdout is piped', {}, TTY, {}],
    ['stdin is not a terminal', {}, {}, TTY],
    ['an agent started the shell', { CLAUDECODE: '1' }, TTY, TTY],
  ])('refused when %s: nothing asked, printed or sent', async (_what, env, stdin, stdout) => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = jest.spyOn(global, 'fetch');
    const before = process.exitCode;
    await runSetup({ env, stdin, stdout });
    expect(process.exitCode).toBe(1);
    process.exitCode = before;
    expect(log).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    const said = error.mock.calls.flat().join(' ');
    expect(said).toMatch(/setup works only in your own terminal/);
    expect(said).toMatch(/totalreclaw_pair/);
    jest.restoreAllMocks();
  });

  test.each([
    ['index.js setup', ['index.js', 'setup']],
    ['the totalreclaw-setup file', ['cli/setup.js']],
  ])('the built command (%s) with a piped output exits 1 and writes nothing', (_what, [entry, ...args]) => {
    const own = fs.mkdtempSync(path.join(home, 'setup-'));
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'dist', entry), ...args], {
      env: { PATH: process.env.PATH ?? '', HOME: own, TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9' },
      input: 'n\nyes\n',
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.status).toBe(1);
    expect(r.stdout).toBe('');
    expect(r.stderr).toMatch(/setup works only in your own terminal/);
    expect(fs.existsSync(path.join(own, '.totalreclaw', 'credentials.json'))).toBe(false);
  }, 90_000);
});
