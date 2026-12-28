// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. It sets env vars, starts itself as a child and mocks the network.
/**
 * #642: the `openclaw totalreclaw` command actions run in their own process,
 * which may point at another relay than the gateway. None of them may write or
 * delete the billing cache they share with it.
 *
 * Runs the real `register()` and the real command action, with a mocked
 * network and a temporary HOME. Each action runs in its own child process,
 * because setup runs once per process.
 *
 * Run with: npx tsx cli/openclaw-actions.test.ts
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ANSWERED_EDGE = '0x' + '2'.repeat(40);
const CACHED_EDGE = '0x' + '9'.repeat(40);
const TEA = '[{"id":"1","memory":"the user likes tea"}]';

interface Scenario {
  action: string;
  args: unknown[];
  /** The billing answer; 'stall' never answers, 'down' fails. */
  billing?: 'stall' | 'down' | Record<string, unknown>;
  cacheTier?: string;
  env?: Record<string, string>;
}

const ANSWER = { tier: 'pro', chain_id: 100, data_edge_address: ANSWERED_EDGE };
const REAL_IMPORT: Scenario = { action: 'import from', args: ['mem0', { content: TEA, json: true, yes: true }] };
const SCENARIOS: Record<string, Scenario> = {
  'import from': { action: 'import from', args: ['mem0', { content: TEA, dryRun: true, json: true }] },
  'import status': { action: 'import status', args: [{ json: true }] },
  'import abort': { action: 'import abort', args: ['no-such-import', { json: true }] },
  upgrade: { action: 'upgrade', args: [{ json: true }] },
  export: { action: 'export', args: [{ format: 'json', json: true }] },
  'export in an agent shell': { action: 'export', args: [{ format: 'json', json: true }], env: { OPENCLAW_SHELL: 'exec' } },
  'real import': REAL_IMPORT,
  // No terminal and no --yes: nothing is sent.
  'import without yes': { action: 'import from', args: ['mem0', { content: TEA, json: true }] },
  'real import, cache of another relay': { ...REAL_IMPORT, cacheTier: 'free' },
  'real import, no contract in the answer': { ...REAL_IMPORT, billing: { tier: 'pro', chain_id: 100 } },
  'real import, billing down, cached pro': { ...REAL_IMPORT, billing: 'down', cacheTier: 'pro', env: { TOTALRECLAW_DATA_EDGE_ADDRESS: ANSWERED_EDGE } },
  'import status, stalled billing': { action: 'import status', args: [{ json: true }], billing: 'stall' },
};

interface Report {
  billing: number;
  sponsored: string[];
  stdout: string;
  ms: number;
}

async function child(name: string): Promise<void> {
  const scenario = SCENARIOS[name];
  const report: Report = { billing: 0, sponsored: [], stdout: '', ms: 0 };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // A relay without sign-in.
    if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
    if (url.includes('/v1/billing/status')) {
      report.billing++;
      const answer = scenario.billing ?? ANSWER;
      if (answer === 'down') throw new Error('network down');
      if (answer === 'stall') {
        // A real request holds a socket open; the timeout signal alone does not keep the process alive.
        const socket = setInterval(() => {}, 1_000);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            clearInterval(socket);
            reject(init.signal!.reason);
          });
        });
      }
      return json(answer);
    }
    if (url.includes('/v1/billing/checkout')) return json({ checkout_url: 'http://checkout.test' });
    if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
    if (!url.startsWith('http://relay.test') && init?.method !== 'POST') throw new Error('no network');
    const req = JSON.parse(String(init?.body ?? '{}'));
    const reply = (result: unknown) => json({ jsonrpc: '2.0', id: req.id ?? 1, result });
    if (req.method === 'pimlico_getUserOperationGasPrice') return reply({ fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' } });
    if (req.method === 'eth_getCode') return reply('0x1234');
    if (req.method === 'eth_call') return reply('0x0');
    if (req.method === 'eth_estimateUserOperationGas') {
      return reply({ callGasLimit: '0x10000', verificationGasLimit: '0x10000', preVerificationGas: '0x10000' });
    }
    if (req.method) {
      // The write stops here; its callData names the contract.
      if (req.params?.[0]?.callData) report.sponsored.push(String(req.params[0].callData).toLowerCase());
      return json({ jsonrpc: '2.0', id: req.id ?? 1, error: { message: 'stop here' } });
    }
    return json({ data: { facts: [] } });
  }) as typeof fetch;

  const { default: plugin } = await import('../index.js');
  const actions = new Map<string, (...a: unknown[]) => unknown>();
  class Cmd {
    commands: Cmd[] = [];
    constructor(readonly path: string) {}
    name(): string { return this.path.split(' ').pop()!; }
    command(n: string): Cmd {
      const c = new Cmd(`${this.path} ${n.split(' ')[0]}`.trim());
      this.commands.push(c);
      return c;
    }
    description(): this { return this; }
    option(): this { return this; }
    argument(): this { return this; }
    action(fn: (...a: unknown[]) => unknown): this { actions.set(this.path.replace(/^totalreclaw /, ''), fn); return this; }
  }
  const noop = (): void => {};
  let cli: ((ctx: { program: unknown }) => unknown) | undefined;
  plugin.register({
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    config: { agents: { defaults: { model: {} } }, models: { providers: {} } },
    pluginConfig: {},
    registerTool: noop, registerService: noop, on: noop, registerCommand: noop, registerHttpRoute: noop,
    registerCli: (cb: (ctx: { program: unknown }) => unknown) => { cli = cb; },
  } as unknown as Parameters<typeof plugin.register>[0]);
  await cli!({ program: new Cmd('') });
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string) => { report.stdout += chunk; return true; }) as typeof process.stdout.write;
  const started = Date.now();
  await actions.get(scenario.action)!(...scenario.args);
  report.ms = Date.now() - started;
  process.stdout.write = write;
  process.stderr.write(`\nreport=${JSON.stringify(report)}\n`);
  process.exit(0);
}

function parent(): void {
  let failures = 0;
  let n = 0;
  const assert = (cond: boolean, name: string): void => {
    n++;
    if (!cond) failures++;
    console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
  };
  const self = fileURLToPath(import.meta.url);
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-actions-'));
    const dir = path.join(home, '.totalreclaw');
    fs.mkdirSync(dir);
    // Public BIP-39 test vector.
    fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
      mnemonic: 'test test test test test test test test test test test junk',
      userId: 'u-test',
      salt: Buffer.alloc(32, 1).toString('base64'),
    }));
    fs.chmodSync(path.join(dir, 'credentials.json'), 0o600);
    const cache = path.join(dir, 'billing-cache.json');
    const before = JSON.stringify({ tier: scenario.cacheTier ?? 'free', chain_id: 100, data_edge_address: CACHED_EDGE, checked_at: Date.now() });
    fs.writeFileSync(cache, before);
    const r = spawnSync(process.execPath, [...process.execArgv, self, name], {
      encoding: 'utf-8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TOTALRECLAW_SERVER_URL: 'http://relay.test',
        TOTALRECLAW_CREDENTIALS_PATH: path.join(dir, 'credentials.json'),
        TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
        ...scenario.env,
      },
    });
    const line = r.stderr.split('\n').find((l) => l.startsWith('report='));
    const report: Report = line ? JSON.parse(line.slice(7)) : { billing: 0, sponsored: [], stdout: '', ms: 0 };
    // The refusal in an agent's shell comes before any setup.
    const setUp = report.billing > 0 || name === 'export in an agent shell';
    assert(setUp, `${name}: setup ran${setUp ? '' : ` — ${r.stdout} ${r.stderr.slice(-600)}`}`);
    const got = `${report.stdout.slice(0, 300)} sponsored=${report.sponsored.length} ms=${report.ms}`;
    if (name === 'real import' || name === 'real import, cache of another relay') {
      const data = report.sponsored.join();
      assert(data.includes(ANSWERED_EDGE.slice(2)) && !data.includes(CACHED_EDGE.slice(2)), `${name}: writes to the answered contract (${got})`);
    }
    if (name === 'export') {
      assert(report.stdout.includes('"ok":true,"count":0') && report.stdout.includes('"path":null'), `${name}: an empty vault gives no file (${got})`);
    }
    if (name === 'export in an agent shell') {
      assert(report.stdout === '' && report.billing === 0, `${name}: nothing is read (${got})`);
    }
    if (name === 'import without yes') {
      assert(report.stdout.includes('consent_required') && report.sponsored.length === 0, `${name}: stops, nothing written (${got})`);
    }
    if (name === 'real import, no contract in the answer') {
      assert(report.stdout.includes('routing_unknown') && report.sponsored.length === 0, `${name}: routing_unknown, nothing written (${got})`);
    }
    if (name === 'real import, billing down, cached pro') {
      assert(report.stdout.includes('tier_unknown') && report.sponsored.length === 0, `${name}: tier_unknown, nothing written (${got})`);
    }
    if (name === 'import status, stalled billing') {
      assert(setUp && report.ms < 20_000, `${name}: does not hang (${got})`);
    }
    assert(fs.existsSync(cache) && fs.readFileSync(cache, 'utf-8') === before, `${name}: the billing cache is as it was`);
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log(`# ${n - failures}/${n} passed`);
  process.exit(failures > 0 ? 1 : 0);
}

if (process.argv[2]) await child(process.argv[2]);
else parent();
