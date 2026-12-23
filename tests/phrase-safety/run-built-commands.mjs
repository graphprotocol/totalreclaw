// Runs the BUILT plugin commands with a known test phrase in a temporary home and
// searches everything they print for the phrase (#984). Build skill/plugin first.
//
// Usage: node tests/phrase-safety/run-built-commands.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const dist = path.resolve(path.dirname(self), '../../skill/plugin/dist');

// Public BIP-39 test vector.
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

// ── child: one `openclaw totalreclaw ...` command, as OpenClaw registers it ──
if (process.argv[2] === 'openclaw') {
  const actions = new Map();
  class Cmd {
    commands = [];
    constructor(name) { this.full = name; }
    command(spec) {
      const child = new Cmd(`${this.full} ${spec.split(' ')[0]}`.trim());
      child.short = spec.split(' ')[0];
      this.commands.push(child);
      return child;
    }
    name() { return this.short ?? ''; }
    description() { return this; }
    option() { return this; }
    argument() { return this; }
    action(fn) { actions.set(this.full, fn); return this; }
  }
  const print = (m) => process.stderr.write(`${m}\n`);
  const noop = () => {};
  let cli;
  const { default: plugin } = await import(pathToFileURL(path.join(dist, 'index.js')).href);
  plugin.register({
    logger: { info: print, warn: print, error: print, debug: print },
    config: { agents: { defaults: { model: {} } }, models: { providers: {} } },
    pluginConfig: {},
    registerTool: noop, on: noop, registerCommand: noop, registerHttpRoute: noop, registerService: noop,
    registerCli: (cb) => { cli = cb; },
  });
  await cli({ program: new Cmd('') });
  const [name, json] = process.argv.slice(3);
  await actions.get(name)(...JSON.parse(json));
  setTimeout(() => process.exit(0), 500);
} else {
  await main();
}

/** True when two words of the phrase follow each other, in text or in JSON. */
function holds(output, phrase) {
  const flat = (s) => ` ${s.toLowerCase()
    .replace(/\u001b\[[0-9;]*m/g, ' ')
    .replace(/\\[nrt]/g, ' ')
    .replace(/[^a-z]+/g, ' ')} `;
  const text = flat(output);
  const words = phrase.split(' ');
  // Also the first and the last word on one line, the form of #670.
  const ends = output.split('\n').some((line) => [words[0], words.at(-1)].every((w) => flat(line).includes(` ${w} `)));
  return ends || words.slice(1).some((w, i) => text.includes(` ${words[i]} ${w} `));
}

async function main() {
  let failures = 0;
  const check = (ok, name, detail = '') => {
    console.log(`${ok ? 'ok' : 'not ok'} - ${name}`);
    if (!ok) {
      failures++;
      // Test phrases only, never a real one.
      console.log(detail.split('\n').slice(-8).map((l) => `    ${l}`).join('\n'));
    }
  };

  for (const [form, text] of [
    ['plain', `phrase: ${PHRASE}`],
    ['a JSON array', JSON.stringify(PHRASE.split(' '))],
    ['the first and last word', `hint: ${PHRASE.split(' ')[0]} ... ${PHRASE.split(' ').at(-1)}`],
    ['numbered lines', PHRASE.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n')],
  ]) {
    check(holds(text, PHRASE), `the search finds the phrase as ${form}`);
  }

  // A local stand-in for the relay. Nothing leaves this machine.
  const relay = http.createServer((req, res) => {
    const body = req.url.startsWith('/v1/subgraph')
      ? { data: { facts: [] } }
      : { tier: 'free', chain_id: 100, data_edge_address: `0x${'11'.repeat(20)}`, user_id: 'u-test' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  relay.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${relay.address().port}`;

  const home = (withAccount) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-984-'));
    fs.mkdirSync(path.join(dir, '.totalreclaw'));
    if (withAccount) {
      fs.writeFileSync(path.join(dir, '.totalreclaw', 'credentials.json'), JSON.stringify({
        mnemonic: PHRASE, userId: 'u-test', salt: Buffer.alloc(32, 1).toString('base64'),
      }), { mode: 0o600 });
    }
    return dir;
  };

  // stdin and stdout are pipes, as for an agent with a shell.
  const run = (dir, args, input) => new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TOTALRECLAW_SERVER_URL: url,
        TOTALRECLAW_PAIR_RELAY_URL: url.replace('http', 'ws'),
        TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
      },
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.stdin.end(input);
    child.on('close', (code) => resolve({ code, output }));
  });
  const openclaw = (name, ...args) => [self, 'openclaw', `totalreclaw ${name}`, JSON.stringify(args)];
  const tr = (...args) => [path.join(dist, 'cli', 'tr-cli.js'), ...args];

  // `ran` shows that the command reached its own output.
  const commands = [
    ['onboard', openclaw('onboard', {}), /terminal/],
    ['onboard --non-interactive (account exists)', openclaw('onboard', { nonInteractive: true, json: true, mode: 'generate' }), /already-active/],
    ['status', openclaw('status'), /onboarding|account|state/i],
    ['pair', openclaw('pair', undefined, {}), /pair|account/i],
    ['import status', openclaw('import status', { json: true }), /no_active_import/],
    ['tr status', tr('status'), /onboard|account|state|credentials/i],
    ['tr status --json', tr('status', '--json'), /\{/],
    ['tr export', tr('export'), /\[\]|memories/i],
    ['tr pair', tr('pair', '--json'), /pair|error/i],
  ];
  for (const [name, args, ran] of commands) {
    const dir = home(true);
    const { code, output } = await run(dir, args, '1\n');
    check(ran.test(output), `${name}: ran`, `exit ${code}\n${output}`);
    check(!holds(output, PHRASE), `${name}: prints no part of the phrase`, output);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Without an account: `onboard` needs a terminal and creates nothing.
  {
    const dir = home(false);
    const { code, output } = await run(dir, openclaw('onboard', {}), '1\n');
    check(code === 1 && /terminal/.test(output), 'onboard without a terminal is refused', `exit ${code}\n${output}`);
    check(!fs.existsSync(path.join(dir, '.totalreclaw', 'credentials.json')), 'no account is created', output);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // A newly generated phrase is not printed either.
  {
    const dir = home(false);
    const { code, output } = await run(dir, openclaw('onboard', { nonInteractive: true, json: true, mode: 'generate' }));
    const file = path.join(dir, '.totalreclaw', 'credentials.json');
    const phrase = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')).mnemonic : '';
    check(!!phrase, 'onboard --non-interactive creates an account', `exit ${code}\n${output}`);
    check(!!phrase && !holds(output, phrase), 'the new phrase is not printed', output.replaceAll(phrase || ' ', '<phrase>'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  relay.close();
  process.exit(failures > 0 ? 1 : 0);
}
