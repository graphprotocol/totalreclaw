// scanner-sim: allow (test only; not in the npm package)
/** register() writes into the workspaces that the host names, loaded from the real plugin. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A machine with nothing set up, and no network.
const home = mkdtempSync(path.join(os.tmpdir(), 'tr-ws-wiring-'));
process.env.HOME = home;
delete process.env.TOTALRECLAW_RECOVERY_PHRASE;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(home, 'credentials.json');
globalThis.fetch = async () => {
  throw new Error('no network in this test');
};

const { default: plugin } = await import('../index.js');

const at = (...p: string[]): string => path.join(home, ...p);
// Each workspace has been set up by the host and holds a skill copy of an earlier release.
for (const ws of ['one', 'two']) {
  mkdirSync(at(ws, 'skills', 'totalreclaw'), { recursive: true });
  writeFileSync(at(ws, 'IDENTITY.md'), '');
  writeFileSync(at(ws, 'skills', 'totalreclaw', 'SKILL.md'), 'old');
}

type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

/** Registers the plugin and runs one turn. Returns the warnings. */
async function run(runtime: () => unknown): Promise<string[]> {
  const warns: string[] = [];
  const handlers = new Map<string, Handler>();
  const noop = () => {};
  const target: Record<string, unknown> = {
    logger: { info: noop, warn: (line: string) => warns.push(line), error: noop, debug: noop },
    config: { agents: { list: [{ id: 'one' }, { id: 'two' }] } },
    pluginConfig: {},
    on: (hook: string, handler: Handler) => handlers.set(hook, handler),
  };
  Object.defineProperty(target, 'runtime', { get: runtime, enumerable: true });
  plugin.register(
    new Proxy(target, { get: (t, key: string) => (key in t ? t[key] : key.startsWith('register') ? noop : undefined) }) as never,
  );
  await handlers.get('before_prompt_build')!({ prompt: 'what do you remember about me?' }, { runId: 'r', sessionKey: 'agent:one:main' });
  return warns;
}

/** Folders where the refresh of a skill copy was tried (the source tree has no bundled SKILL.md). */
const tried = (warns: string[]): number => warns.filter((line) => line.includes('skill auto-register')).length;

const listing = await run(() => {
  throw new Error('only listing commands');
});
assert.equal(tried(listing), 0, 'listing: no skill copy is touched');
for (const dir of [['one'], ['two'], ['.openclaw', 'workspace']]) {
  assert.ok(!existsSync(at(...dir, 'MEMORY.md')), `listing: no header in ${dir.join('/')}`);
}

const warns = await run(() => ({
  agent: {
    resolveAgentWorkspaceDir: (_cfg: unknown, id: string) => at(id),
    session: { getSessionEntry: () => undefined },
  },
}));
assert.equal(tried(warns), 2, 'two agents: both skill copies');
for (const ws of ['one', 'two']) {
  assert.match(readFileSync(at(ws, 'MEMORY.md'), 'utf-8'), /TotalReclaw is active/, `header in ${ws}`);
}
assert.ok(!existsSync(at('.openclaw', 'workspace')), 'the folder that is not in use is not made');

console.log('ok - agent-workspaces wiring');
process.exit(0);
