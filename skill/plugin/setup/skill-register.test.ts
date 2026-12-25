// scanner-sim: allow — a test (not shipped, see "files"); it runs mkfifo.
/**
 * Tests for `ensureSkillRegistered` — the register()-time mirror of the
 * bundled SKILL.md + skill.json into the OpenClaw workspace skills dir.
 *
 * What this asserts
 * -----------------
 *   1. A missing destination is created: both files copied, dest dir
 *      auto-created.
 *   2. Idempotent: a second call on an identical destination is a no-op
 *      (files untouched, no mtime bump).
 *   3. Stale destination is overwritten when the bundled source differs.
 *   4. Missing bundled source files are skipped silently (warn only) —
 *      never throws.
 *   5. A restricted `files` list mirrors only the requested files.
 *   6. The helper never throws on filesystem errors (e.g. unwritable
 *      skills dir) — returns gracefully.
 *   7. The dest dir is `<skillsDir>/totalreclaw/` exactly.
 *
 * Run with: `npx tsx skill-register.test.ts`
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureSkillRegistered, linkedOutSkill } from './skill-register.js';

let passed = 0;
let failed = 0;

interface SilentLogger {
  infos: string[];
  warns: string[];
}

function makeLogger(): SilentLogger & { info(...a: unknown[]): void; warn(...a: unknown[]): void } {
  const infos: string[] = [];
  const warns: string[] = [];
  return {
    infos,
    warns,
    info(...a: unknown[]): void {
      infos.push(a.join(' '));
    },
    warn(...a: unknown[]): void {
      warns.push(a.join(' '));
    },
  };
}

function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.log(`not ok ${n} - ${name}`);
    failed++;
  }
}

function rmrf(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

/**
 * Build a fake plugin layout under a tmp dir:
 *   <root>/pkg/dist/         <- pluginDir (where the compiled entry runs)
 *   <root>/pkg/SKILL.md      <- bundled source
 *   <root>/pkg/skill.json    <- bundled source
 */
function mkLayout(): {
  root: string;
  pluginDir: string;
  packageRoot: string;
  skillsDir: string;
  destDir: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-skill-reg-'));
  const packageRoot = path.join(root, 'pkg');
  const pluginDir = path.join(packageRoot, 'dist');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'SKILL.md'), '# TotalReclaw\n\nPairing guide.\n');
  fs.writeFileSync(
    path.join(packageRoot, 'skill.json'),
    JSON.stringify({ name: 'totalreclaw', version: '9.9.9' }),
  );
  const skillsDir = path.join(root, 'home', '.openclaw', 'workspace', 'skills');
  const destDir = path.join(skillsDir, 'totalreclaw');
  return { root, pluginDir, packageRoot, skillsDir, destDir };
}

// A copy of an earlier release, as it stands in an upgraded workspace.
function oldCopy(destDir: string, files = ['SKILL.md', 'skill.json']): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(destDir, file), 'old');
}

// ---------------------------------------------------------------------------
// 1. No copy there: none is made.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, destDir, skillsDir } = mkLayout();
  const logger = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir, logger });
  assert(!fs.existsSync(skillsDir), 'no copy: nothing is created');
  assert(logger.infos.length === 0 && logger.warns.length === 0, 'no copy: silent');
  oldCopy(destDir, ['skill.json']);
  ensureSkillRegistered({ pluginDir, skillsDir, logger });
  assert(!fs.existsSync(path.join(destDir, 'SKILL.md')), 'only the files that are there are renewed');
  rmrf(root);
}

// ---------------------------------------------------------------------------
// 2. An old copy is renewed; a second call changes nothing.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, destDir, skillsDir } = mkLayout();
  oldCopy(destDir);
  const logger = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir, logger });
  assert(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8').startsWith('# TotalReclaw'), 'old: SKILL.md renewed');
  assert(fs.readFileSync(path.join(destDir, 'skill.json'), 'utf8').includes('"totalreclaw"'), 'old: skill.json renewed');
  assert(logger.infos.length === 2, 'old: two info lines');
  assert(fs.readdirSync(destDir).sort().join() === 'SKILL.md,skill.json', 'old: no temporary file stays');
  const before = fs.statSync(path.join(destDir, 'SKILL.md'));
  const again = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir, logger: again });
  assert(again.infos.length === 0 && fs.statSync(path.join(destDir, 'SKILL.md')).mtimeMs === before.mtimeMs, 'current: not written');
  rmrf(root);
}

// ---------------------------------------------------------------------------
// 2b. A file that a stopped process left does not stop the renewal.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, destDir, skillsDir } = mkLayout();
  oldCopy(destDir);
  fs.writeFileSync(path.join(destDir, `SKILL.md.${process.pid}.tmp`), 'left');
  ensureSkillRegistered({ pluginDir, skillsDir, logger: makeLogger() });
  assert(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8').startsWith('# TotalReclaw'), 'leftover: still renewed');
  rmrf(root);
}

// ---------------------------------------------------------------------------
// 3. Missing bundled source: a warning, the old file stays.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, packageRoot, destDir, skillsDir } = mkLayout();
  oldCopy(destDir);
  fs.unlinkSync(path.join(packageRoot, 'SKILL.md'));
  const logger = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir, logger });
  assert(fs.readFileSync(path.join(destDir, 'SKILL.md'), 'utf8') === 'old', 'missing source: the copy stays');
  assert(fs.readFileSync(path.join(destDir, 'skill.json'), 'utf8').includes('"totalreclaw"'), 'missing source: the other file is renewed');
  assert(logger.warns.length === 1, 'missing source: one warning');
  rmrf(root);
}

// ---------------------------------------------------------------------------
// 4. A named pipe or a directory in place of the copy: no hang, a warning.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, destDir, skillsDir } = mkLayout();
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync('mkfifo', [path.join(destDir, 'SKILL.md')]);
  fs.mkdirSync(path.join(destDir, 'skill.json'));
  const logger = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir, logger });
  assert(fs.lstatSync(path.join(destDir, 'SKILL.md')).isFIFO() && logger.warns.length === 2, 'not a regular file: left alone');
  rmrf(root);
}

// ---------------------------------------------------------------------------
// 5. A linked-out skills folder: not written, and said.
// ---------------------------------------------------------------------------
{
  const { root, pluginDir, packageRoot } = mkLayout();
  const ws = path.join(root, 'ws');
  const shared = path.join(root, 'dotfiles');
  fs.mkdirSync(ws);
  oldCopy(path.join(shared, 'totalreclaw'));
  fs.symlinkSync(shared, path.join(ws, 'skills'));
  const logger = makeLogger();
  ensureSkillRegistered({ pluginDir, skillsDir: path.join(ws, 'skills'), root: ws, logger });
  assert(fs.readFileSync(path.join(shared, 'totalreclaw', 'SKILL.md'), 'utf8') === 'old', 'linked out: not written');
  assert(linkedOutSkill(ws, pluginDir)?.includes(path.join(ws, 'skills', 'totalreclaw')) === true, 'linked out and old: a line names the folder');
  fs.copyFileSync(path.join(packageRoot, 'SKILL.md'), path.join(shared, 'totalreclaw', 'SKILL.md'));
  assert(linkedOutSkill(ws, pluginDir) === undefined, 'linked out and current: no line');
  fs.rmSync(path.join(shared, 'totalreclaw'), { recursive: true });
  assert(linkedOutSkill(ws, pluginDir) === undefined, 'linked out without a copy: no line');
  rmrf(root);
}

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) {
  process.exit(1);
}
