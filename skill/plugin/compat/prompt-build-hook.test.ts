// scanner-sim: allow (test only; not in the npm package)
/** The registered `before_prompt_build` handler, loaded from the real plugin (#1016). */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A machine with nothing set up, and no network.
const home = mkdtempSync(path.join(os.tmpdir(), 'tr-hook-'));
process.env.HOME = home;
delete process.env.TOTALRECLAW_RECOVERY_PHRASE;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(home, 'credentials.json');
globalThis.fetch = async () => {
  throw new Error('no network in this test');
};

const { default: plugin } = await import('../index.js');

type Handler = (event: unknown, ctx: unknown) => Promise<{ prependContext: string } | undefined>;
const handlers = new Map<string, Handler>();
const noop = () => {};
const api = new Proxy(
  {
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    config: {},
    pluginConfig: {},
    // The command line session: a direct chat of the owner.
    runtime: { agent: { session: { getSessionEntry: () => undefined } } },
    on: (hook: string, handler: Handler) => handlers.set(hook, handler),
  } as Record<string, unknown>,
  { get: (target, key: string) => (key in target ? target[key] : key.startsWith('register') ? noop : undefined) },
);
plugin.register(api as never);
const hook = handlers.get('before_prompt_build');
assert.ok(hook, 'no before_prompt_build handler');

const ask = (runId: string, prompt = 'what do you remember about me?') => hook({ prompt }, { runId, sessionKey: 'agent:main:main' });
const first = await ask('r1');
assert.match(first?.prependContext ?? '', /setup pending/);
// The same run again gets the same block, with its one-time welcome.
assert.equal((await ask('r1'))?.prependContext, first?.prependContext);
// The next run does not get the welcome a second time.
const next = await ask('r2');
assert.match(next?.prependContext ?? '', /setup pending/);
assert.ok(next!.prependContext.length < first!.prependContext.length);
// A short prompt gets nothing.
assert.equal(await ask('r3', 'hi'), undefined);

console.log('ok - prompt-build-hook');
process.exit(0);
