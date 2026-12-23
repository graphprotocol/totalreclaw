/**
 * The wizard prints the recovery phrase, so it runs for a person only (#984).
 * A terminal is not enough: OpenClaw can give the agent's shell one, and marks
 * that shell with OPENCLAW_SHELL.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { atOwnTerminal, registerOnboardingCli } from './onboarding-cli.js';

test('a person has a terminal and no OpenClaw shell marker', () => {
  const tty = { isTTY: true };
  assert.equal(atOwnTerminal({}, tty, tty), true);
  assert.equal(atOwnTerminal({ OPENCLAW_SHELL: '' }, tty, tty), true);
  assert.equal(atOwnTerminal({}, {}, tty), false);
  assert.equal(atOwnTerminal({}, tty, {}), false);
  for (const marker of ['exec', 'acp-client', 'tui-local']) {
    assert.equal(atOwnTerminal({ OPENCLAW_SHELL: marker }, tty, tty), false, marker);
  }
});

test('onboard in the agent shell, with a terminal: refused, nothing printed or written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-agent-shell-'));
  const actions: Array<(opts: object) => Promise<void>> = [];
  const command: Record<string, unknown> = {};
  for (const name of ['command', 'description', 'option', 'requiredOption', 'argument']) {
    command[name] = () => command;
  }
  command.action = (fn: (opts: object) => Promise<void>) => {
    actions.push(fn);
    return command;
  };
  registerOnboardingCli(command as unknown as import('commander').Command, {
    credentialsPath: path.join(dir, 'credentials.json'),
    statePath: path.join(dir, 'state.json'),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const real = {
    exit: process.exit,
    out: process.stdout.write,
    err: process.stderr.write,
    inTTY: process.stdin.isTTY,
    outTTY: process.stdout.isTTY,
    marker: process.env.OPENCLAW_SHELL,
  };
  let out = '';
  let err = '';
  let code: unknown;
  let timer: NodeJS.Timeout | undefined;
  try {
    process.env.OPENCLAW_SHELL = 'exec';
    process.stdin.isTTY = true;
    process.stdout.isTTY = true;
    process.stdout.write = ((chunk: unknown) => ((out += String(chunk)), true)) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => ((err += String(chunk)), true)) as typeof process.stderr.write;
    process.exit = ((c?: number) => {
      code = c;
      throw new Error('exit');
    }) as typeof process.exit;
    // A wizard that starts waits for input: end it, or the failure is never reported.
    const started = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('the wizard started')), 5000);
    });
    await assert.rejects(Promise.race([actions[0]({}), started]), /^Error: exit$/);
  } finally {
    clearTimeout(timer);
    process.exit = real.exit;
    process.stdout.write = real.out;
    process.stderr.write = real.err;
    process.stdin.isTTY = real.inTTY;
    process.stdout.isTTY = real.outTTY;
    if (real.marker === undefined) delete process.env.OPENCLAW_SHELL;
    else process.env.OPENCLAW_SHELL = real.marker;
  }
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /your own terminal/);
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
