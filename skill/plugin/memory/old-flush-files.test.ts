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
