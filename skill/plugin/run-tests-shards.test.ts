// scanner-sim: allow — CI-only test; it starts run-tests.mjs. Test files are not in the npm tarball.
/**
 * The CI job runs the test files in parts (`TEST_SHARD=i/n`). Every file must
 * be in exactly one part, and a bad value must stop the run.
 *
 * Run with: npx tsx run-tests-shards.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

// `--list` prints the files of a run and runs none of them.
function list(shard?: string): { status: number | null; files: string[] } {
  const env = { ...process.env };
  delete env.TEST_SHARD;
  delete env.TEST_SHARD_LIST;
  if (shard !== undefined) env.TEST_SHARD = shard;
  const res = spawnSync(process.execPath, ['run-tests.mjs', '--list'], { cwd: ROOT, env, encoding: 'utf8', timeout: 30_000 });
  return { status: res.status, files: res.stdout.split('\n').filter(Boolean) };
}

const all = list();
assert.equal(all.status, 0);
assert.ok(all.files.length > 100 && all.files.includes('run-tests-shards.test.ts'), `only ${all.files.length} files`);

for (const n of [1, 2, 3, 4, 7]) {
  const parts = Array.from({ length: n }, (_, i) => list(`${i + 1}/${n}`));
  assert.ok(parts.every((p) => p.status === 0 && p.files.length > 0), `n=${n}: a part is empty or failed`);
  assert.deepEqual(parts.flatMap((p) => p.files).sort(), [...all.files].sort(), `n=${n}: every file exactly once`);
}
console.log('ok 1 - every test file is in exactly one part');

for (const bad of ['0/4', '5/4', '1/0', '4', 'a/b', '1/4/2', ' ']) {
  const res = list(bad);
  assert.ok(res.status !== 0 && res.files.length === 0, `TEST_SHARD=${JSON.stringify(bad)} was accepted`);
}
console.log('ok 2 - a bad TEST_SHARD stops the run');
