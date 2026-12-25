/**
 * Run with: npx tsx memory/agent-workspaces.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureSkillRegistered } from '../setup/skill-register.js';
import { hostWorkspaces, staysInside, writableWorkspaces } from './agent-workspaces.js';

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

// The skill copy never goes through a link out of the workspace.
fs.mkdirSync(at('pkg', 'dist'), { recursive: true });
fs.writeFileSync(at('pkg', 'SKILL.md'), 'skill');
fs.writeFileSync(at('pkg', 'skill.json'), '{}');
const register = (root: string): void =>
  ensureSkillRegistered({ pluginDir: at('pkg', 'dist'), skillsDir: path.join(root, 'skills'), root, logger: { info() {}, warn() {} } });
register(at('custom'));
assert(fs.existsSync(at('custom', 'skills', 'totalreclaw', 'SKILL.md')), 'skill copy in the workspace');
fs.mkdirSync(at('linked'));
fs.symlinkSync(at('outside'), at('linked', 'skills'));
register(at('linked'));
assert(fs.readdirSync(at('outside')).length === 0, 'skills/ links out: nothing is written there');
fs.writeFileSync(at('outside', 'mine.md'), 'mine');
fs.mkdirSync(at('filelink', 'skills', 'totalreclaw'), { recursive: true });
fs.symlinkSync(at('outside', 'mine.md'), at('filelink', 'skills', 'totalreclaw', 'SKILL.md'));
register(at('filelink'));
assert(fs.readFileSync(at('outside', 'mine.md'), 'utf-8') === 'mine', 'SKILL.md links out: the target is not changed');

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
