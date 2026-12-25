// scanner-sim: allow — a test (not shipped, see "files"); it runs mkfifo.
/**
 * Run with: npx tsx memory/agent-workspaces.test.ts
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureMemoryHeaderFile } from '../fs-helpers.js';
import { hostWorkspaces, mayCreateHeader, staysInside, writableWorkspaces } from './agent-workspaces.js';

let passed = 0;
let failed = 0;
function assert(ok: boolean, name: string): void {
  console.log(`${ok ? 'ok' : 'not ok'} ${passed + failed + 1} - ${name}`);
  if (ok) passed++;
  else failed++;
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ws-'));
const at = (...p: string[]): string => path.join(TMP, ...p);
const resolve = (_cfg: unknown, id: string): string => at(id === 'other' ? 'ws-other' : 'custom');
const api = (config: unknown) => ({ config, runtime: { agent: { resolveAgentWorkspaceDir: resolve } } });

assert(hostWorkspaces(api({}))?.join() === at('custom'), 'no list of agents: the workspace of main');
assert(
  hostWorkspaces(api({ agents: { list: [{ id: 'main' }, { id: 'other' }] } }))?.join() === [at('custom'), at('ws-other')].join(),
  'agents.list: each agent',
);
assert(
  hostWorkspaces(api({ agents: { entries: { other: {} } } }))?.join() === at('ws-other'),
  'agents.entries: each agent, and no main that is not there',
);
assert(hostWorkspaces({ config: {}, runtime: {} }) === undefined, 'a host without the function does not say');
assert(hostWorkspaces({ config: {} }) === undefined, 'a host without a runtime does not say');
assert(
  hostWorkspaces({ config: {}, runtime: { agent: { resolveAgentWorkspaceDir: () => { throw new Error('no'); } } } }) === undefined,
  'a function that fails does not say',
);
assert(
  hostWorkspaces({ get runtime(): never { throw new Error('listing'); } })?.length === 0,
  'while the host only lists commands, nothing is written',
);

assert(writableWorkspaces(undefined, at('fallback')).join() === at('fallback'), 'not known: the folder of before');
assert(writableWorkspaces([at('custom')], at('fallback')).length === 0, 'a workspace that does not exist yet is left');
fs.mkdirSync(at('custom'));
assert(writableWorkspaces([at('custom'), at('ws-other')], at('fallback')).join() === at('custom'), 'only folders that exist');

fs.mkdirSync(at('outside'));
fs.mkdirSync(at('custom', 'inside'));
fs.symlinkSync(at('outside'), at('custom', 'out'));
fs.symlinkSync(at('custom', 'inside'), at('custom', 'in'));
fs.symlinkSync(at('gone'), at('custom', 'dangling'));
assert(staysInside(at('custom'), at('custom', 'new', 'file')), 'a path that does not exist yet');
assert(staysInside(at('custom'), at('custom', 'in', 'file')), 'a link inside');
assert(!staysInside(at('custom'), at('custom', 'out', 'file')), 'a link out');
assert(!staysInside(at('custom'), at('custom', 'dangling')), 'a link that leads nowhere');

// A MEMORY.md ends the host's first set-up, so it is not made too early.
fs.mkdirSync(at('new'));
const may = (cfg: unknown = {}): boolean => mayCreateHeader(at('new'), cfg);
const put = (name: string): void => fs.writeFileSync(at('new', name), '');
assert(!may(), 'an empty workspace: no new MEMORY.md');
put('AGENTS.md');
assert(!may(), "the user's own AGENTS.md is not the host's set-up");
assert(may({ agents: { defaults: { skipOptionalBootstrapFiles: ['IDENTITY.md'] } } }), 'IDENTITY.md switched off: AGENTS.md counts');
assert(may({ agents: { defaults: { skipBootstrap: true } } }), 'no first set-up at all');
put('IDENTITY.md');
put('BOOTSTRAP.md');
assert(!may(), 'the first set-up runs: no new MEMORY.md');
put('MEMORY.md');
assert(may(), 'a MEMORY.md that is there is updated');
fs.rmSync(at('new', 'MEMORY.md'));
fs.rmSync(at('new', 'BOOTSTRAP.md'));
assert(may(), 'the set-up is over');

// The header is only read from and written to a regular file of at most 2 MB.
const header = 'TotalReclaw is active\n';
const inNew = (name: string): string => {
  fs.mkdirSync(at(name));
  return at(name, 'MEMORY.md');
};
execFileSync('mkfifo', [inNew('pipe')]);
assert(ensureMemoryHeaderFile(at('pipe'), header) === 'error' && fs.lstatSync(at('pipe', 'MEMORY.md')).isFIFO(), 'a named pipe: no hang, left alone');
const big = 'x'.repeat(2 * 1024 * 1024 + 1);
fs.writeFileSync(inNew('big'), big);
assert(ensureMemoryHeaderFile(at('big'), header) === 'error' && fs.statSync(at('big', 'MEMORY.md')).size === big.length, 'over 2 MB: left alone');

// The agents are those of the config as it is now.
assert(
  hostWorkspaces({ config: {}, runtime: { config: { current: () => ({ agents: { list: [{ id: 'other' }] } }) }, agent: { resolveAgentWorkspaceDir: resolve } } })?.join() === at('ws-other'),
  'runtime.config.current() wins over the copy from the start',
);

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
