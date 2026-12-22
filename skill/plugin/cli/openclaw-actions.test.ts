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

const ACTIONS: Record<string, unknown[]> = {
  'import from': ['mem0', { content: '[{"id":"1","memory":"the user likes tea"}]', dryRun: true, json: true }],
  'import status': [{ json: true }],
  'import abort': ['no-such-import', { json: true }],
  upgrade: [{ json: true }],
};

async function child(name: string): Promise<void> {
  let billing = 0;
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/v1/billing/status')) {
      billing++;
      return json({ tier: 'pro', chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
    }
    if (url.includes('/v1/billing/checkout')) return json({ checkout_url: 'http://checkout.test' });
    if (url.includes('/v1/register')) return json({ user_id: 'u-test', success: true });
    const req = JSON.parse(String(init?.body ?? '{}'));
    if (req.params?.[0]?.data?.startsWith('0x8cb84e18')) {
      return json({ jsonrpc: '2.0', id: req.id ?? 1, result: '0x' + '0'.repeat(24) + 'a1'.repeat(20) });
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
  await actions.get(name)!(...ACTIONS[name]);
  process.stderr.write(`\nbilling-requests=${billing}\n`);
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
  for (const name of Object.keys(ACTIONS)) {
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
    const before = JSON.stringify({ tier: 'free', chain_id: 100, data_edge_address: '0x' + '9'.repeat(40), checked_at: Date.now() });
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
      },
    });
    const setUp = /billing-requests=[1-9]/.test(r.stderr);
    assert(setUp, `${name}: setup ran${setUp ? '' : ` — ${r.stdout} ${r.stderr.slice(-600)}`}`);
    assert(fs.existsSync(cache) && fs.readFileSync(cache, 'utf-8') === before, `${name}: the billing cache is as it was`);
    fs.rmSync(home, { recursive: true, force: true });
  }
  console.log(`# ${n - failures}/${n} passed`);
  process.exit(failures > 0 ? 1 : 0);
}

if (process.argv[2]) await child(process.argv[2]);
else parent();
