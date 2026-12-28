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

  // A local stand-in for the relay and the RPC node. local-only.mjs refuses
  // every other connection.
  let pairings = 0;
  const relay = http.createServer((req, res) => {
    // A relay without sign-in.
    if (req.url.startsWith('/v1/auth/')) return void res.writeHead(404).end();
    let asked = '';
    req.on('data', (d) => { asked += d; });
    req.on('end', () => {
      let body = req.url.startsWith('/v1/subgraph')
        ? { data: { facts: [] } }
        : { tier: 'free', chain_id: 100, data_edge_address: `0x${'11'.repeat(20)}`, user_id: 'u-test' };
      if (asked.includes('"jsonrpc"')) {
        // Every eth_call: the address of the test account.
        body = { jsonrpc: '2.0', id: JSON.parse(asked).id, result: `0x${'0'.repeat(24)}${'a1'.repeat(20)}` };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  relay.on('upgrade', (_req, socket) => { pairings++; socket.destroy(); });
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
        TOTALRECLAW_RPC_URL: url,
        NODE_OPTIONS: `--import ${pathToFileURL(path.join(path.dirname(self), 'local-only.mjs')).href}`,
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

  {
    const dir = home(false);
    const { output } = await run(dir, ['-e', "fetch('https://relay.invalid/').catch(() => {})"]);
    check(output.includes('BLOCKED-NETWORK relay.invalid'), 'a call to another host is blocked', output);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /** The JSON object on the last line that holds one. */
  const answer = (output) => {
    for (const line of output.trim().split('\n').reverse()) {
      try {
        const value = JSON.parse(line);
        if (value && typeof value === 'object') return value;
      } catch { /* not this line */ }
    }
    return {};
  };
  const says = (re) => (output) => re.test(output);

  // name, arguments, account in the home, exit code, shape of the answer
  const commands = [
    ['onboard', openclaw('onboard', {}), true, 1, says(/is not a terminal here.*your own terminal/)],
    ['onboard --non-interactive (account exists)', openclaw('onboard', { nonInteractive: true, json: true, mode: 'generate' }), true, 1,
      (o) => answer(o).ok === false && answer(o).error === 'already-active'],
    ['status', openclaw('status'), true, 0, says(/onboarding: complete/)],
    ['pair (account exists)', openclaw('pair', undefined, {}), true, 1, says(/already has a TotalReclaw account/)],
    ['import status', openclaw('import status', { json: true }), true, 0, (o) => answer(o).status === 'no_active_import'],
    ['tr status', tr('status'), true, 0, says(/onboarding: complete/)],
    ['tr status --json', tr('status', '--json'), true, 0, (o) => answer(o).onboarded === true],
    ['tr export', tr('export'), true, 0, says(/^\[\]$/m)],
    ['tr pair (account exists)', tr('pair', '--json'), true, 1, says(/already/i)],
    ['pair', openclaw('pair', undefined, {}), false, 1, says(/pair/i), true],
    ['tr pair', tr('pair', '--json'), false, 1, says(/pair/i), true],
  ];
  for (const [name, args, account, wantCode, shape, pairs] of commands) {
    const dir = home(account);
    const before = pairings;
    const { code, output } = await run(dir, args, '1\n');
    check(code === wantCode && shape(output), `${name}: exit ${wantCode} and its answer`, `exit ${code}\n${output}`);
    if (pairs) check(pairings > before, `${name}: reaches the relay`, output);
    check(!output.includes('BLOCKED-NETWORK'), `${name}: calls no other host`, output);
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
    check(!output.includes('BLOCKED-NETWORK'), 'onboard --non-interactive: calls no other host', output);
    check(!!phrase && !holds(output, phrase), 'the new phrase is not printed', output.replaceAll(phrase || ' ', '<phrase>'));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  relay.close();
  process.exit(failures > 0 ? 1 : 0);
}
