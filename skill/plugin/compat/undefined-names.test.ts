// scanner-sim: allow (test only; not in the npm package)
/**
 * The build runs `tsc --noCheck`, so a name that is used but not imported
 * ships and throws at run time. Automatic recall was broken that way (#1016).
 * This check fails on every "cannot find name" error.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const run = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit', '--pretty', 'false'], {
  cwd: pluginRoot,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
});
assert.equal(run.error, undefined, 'tsc did not start');
assert.notEqual(run.status, null, 'tsc was stopped by a signal');

const lines = run.stdout.split('\n');
// A bad or unreadable config checks nothing: its errors point at no source file.
assert.deepEqual(lines.filter((line) => /^(tsconfig\S*\(\d+,\d+\): )?error TS/.test(line)), []);
assert.ok(run.status === 0 || lines.some((line) => /\.ts\(\d+,\d+\): error TS/.test(line)), run.stdout + run.stderr);
// TS2304 "Cannot find name", TS2552 the same with a suggestion, TS2503 a namespace.
assert.deepEqual(lines.filter((line) => /error TS(2304|2503|2552):/.test(line)), []);
console.log('ok - no undefined names in the plugin');
