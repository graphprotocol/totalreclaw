/**
 * #1025: the dated flush files of older releases stay, become private, and the
 * user is told once where they are.
 * Run with: npx tsx memory/old-flush-files.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { flushWorkspaces, tidyOldFlushFiles } from './old-flush-files.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-flush-'));
const at = (...p: string[]) => path.join(root, ...p);
const mode = (p: string) => fs.statSync(p).mode & 0o777;
const notice = at('state', 'old-flush-files-told');
const lines: string[] = [];
const run = (workspaces: string[]) => {
  lines.length = 0;
  tidyOldFlushFiles({ workspaces, noticePath: notice, log: (line) => lines.push(line) });
};

/** A flush folder as an older release left it. */
function seed(workspace: string): { folder: string; file: string } {
  const folder = at(workspace, '.totalreclaw', 'flush');
  fs.mkdirSync(folder, { recursive: true, mode: 0o755 });
  fs.chmodSync(folder, 0o755);
  const file = path.join(folder, '2026-07-01.jsonl');
  fs.writeFileSync(file, 'MARKER readable memory\n');
  fs.chmodSync(file, 0o644);
  return { folder, file };
}

run([at('empty'), at('missing')]);
assert.deepEqual(lines, [], 'nothing to say without old files');

const one = seed('one');
const other = path.join(one.folder, 'notes.txt');
fs.writeFileSync(other, 'x');
fs.chmodSync(other, 0o644);
fs.writeFileSync(at('outside'), 'x');
fs.chmodSync(at('outside'), 0o644);
fs.symlinkSync(at('outside'), path.join(one.folder, '2026-07-02.jsonl'));

run([at('one'), at('one')]);
assert.equal(fs.readFileSync(one.file, 'utf-8'), 'MARKER readable memory\n', 'the file is kept');
assert.equal(mode(one.file), 0o600);
assert.equal(mode(one.folder), 0o700);
assert.equal(mode(other), 0o644, 'only dated files are touched');
assert.equal(mode(at('outside')), 0o644, 'a link is not followed');
assert.equal(lines.length, 1);
assert.ok(lines[0].includes(one.folder) && /delete/.test(lines[0]), lines[0]);
assert.ok(!lines[0].includes('MARKER'));

run([at('one')]);
assert.deepEqual(lines, [], 'the user is told once');

const two = seed('two');
run([at('one'), at('two')]);
assert.equal(lines.length, 1, 'a folder found later is told too');
assert.ok(lines[0].includes(two.folder) && !lines[0].includes(one.folder));

// Rights never change through a link, also one higher up in the path. The
// folder is still named: its text is readable.
const targetWs = at('linked-target');
const behind = seed('linked-target');
fs.mkdirSync(at('dot-link'));
fs.symlinkSync(path.join(targetWs, '.totalreclaw'), at('dot-link', '.totalreclaw'));
fs.symlinkSync(targetWs, at('workspace-linked'));
fs.symlinkSync(targetWs, at('linked-default'));
for (const [linked, label] of [
  [at('dot-link'), 'a linked .totalreclaw'],
  [at('workspace-linked'), 'a linked workspace-* entry'],
  [at('linked-default'), 'a linked workspace of any name'],
]) {
  run([linked]);
  assert.equal(mode(behind.folder), 0o755, `${label}: folder rights`);
  assert.equal(mode(behind.file), 0o644, `${label}: file rights`);
  assert.equal(lines.length, 1, `${label}: the folder is named`);
  assert.ok(
    lines[0].includes(`${path.join(linked, '.totalreclaw', 'flush')} (left readable: it is behind a link)`),
    lines[0],
  );
}

// A real `workspace-*` folder, as OpenClaw lays it out, is made private.
const real = seed('workspace-real');
run([at('workspace-real')]);
assert.equal(mode(real.folder), 0o700);
assert.equal(mode(real.file), 0o600);
assert.ok(!lines[0].includes('behind a link'), lines[0]);

// A failed chmod names the folder.
const stuck = seed('stuck');
const realChmod = fs.chmodSync;
fs.chmodSync = () => {
  throw Object.assign(new Error('no'), { code: 'EPERM' });
};
try {
  run([at('stuck')]);
} finally {
  fs.chmodSync = realChmod;
}
const failed = lines.find((line) => line.includes('could not be made private'));
assert.ok(failed?.includes(stuck.folder) && failed.includes('EPERM'), lines.join('\n'));
assert.ok(!failed?.includes('MARKER'));

// Without HOME the home folder is the one of the account, as for the poller.
const savedHome = process.env.HOME;
delete process.env.HOME;
try {
  assert.ok(flushWorkspaces({ stateDir: at('oc'), cfg: {} }).includes(path.join(os.homedir(), '.openclaw', 'workspace')));
} finally {
  if (savedHome !== undefined) process.env.HOME = savedHome;
}

// Workspaces, as OpenClaw lays them out.
fs.mkdirSync(at('oc', 'workspace-research'), { recursive: true });
const found = flushWorkspaces({
  home: at('home'),
  stateDir: at('oc'),
  workspaceDir: at('env-ws'),
  cfg: {
    agents: {
      defaults: { workspace: '~/shared' },
      list: [{ id: 'a', workspace: '~/own-a' }, { id: 'b' }],
      entries: { c: { workspace: at('own-c') }, d: {} },
    },
  },
});
for (const expected of [
  at('home', '.openclaw', 'workspace'),
  at('env-ws'),
  at('oc', 'workspace'),
  at('oc', 'workspace-research'),
  at('home', 'shared'),
  at('home', 'shared', 'b'),
  at('home', 'shared', 'd'),
  at('home', 'own-a'),
  at('own-c'),
]) {
  assert.ok(found.includes(expected), `missing ${expected.slice(root.length)}`);
}
assert.ok(flushWorkspaces({ home: at('home'), stateDir: at('nowhere'), cfg: undefined }).length > 0);
assert.ok(flushWorkspaces({ home: at('home'), stateDir: at('nowhere'), cfg: undefined, hostDirs: [at('named-by-host')] }).includes(at('named-by-host')));

// A named profile: the state folder is elsewhere, the workspace is under ~/.openclaw.
fs.mkdirSync(at('home', '.openclaw', 'workspace-research'), { recursive: true });
assert.ok(
  flushWorkspaces({ home: at('home'), stateDir: at('home', '.openclaw-research'), cfg: {} })
    .includes(at('home', '.openclaw', 'workspace-research')),
  'the workspace of a named profile',
);

// An odd config must not stop the clean-up.
const odd = {
  agents: {
    defaults: { workspace: 5 },
    list: [null, 'x', { id: 7, workspace: {} }, { workspace: at('fine') }],
    entries: { x: null },
  },
};
assert.ok(flushWorkspaces({ home: at('home'), stateDir: at('oc'), cfg: odd }).includes(at('fine')));
assert.ok(flushWorkspaces({ home: at('home'), stateDir: at('oc'), cfg: { agents: { list: 'x', entries: 3 } } }).length > 0);

fs.rmSync(root, { recursive: true, force: true });
console.log('old-flush-files.test OK');
