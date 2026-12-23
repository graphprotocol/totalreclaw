/**
 * The plugin registers no hook that a supported OpenClaw version does not know
 * (#1016). OpenClaw only logs a warning for an unknown hook and never calls it,
 * so nothing else fails.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { versions } = JSON.parse(
  readFileSync(join(ROOT, 'compat', 'openclaw-hooks.json'), 'utf8'),
) as { versions: Record<string, string[]> };

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name) ? [path] : [];
  });
}

const registered = sources(ROOT).flatMap((path) =>
  [...readFileSync(path, 'utf8').matchAll(/\bapi\.on\(\s*(['"`])([^'"`]*)\1/g)].map((m) => m[2]),
);

// Every `api.on(` call must name its hook as a literal, or the scan misses it.
const calls = sources(ROOT).flatMap(
  (path) => readFileSync(path, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').match(/\bapi\.on\(/g) ?? [],
);
assert.equal(registered.length, calls.length, 'an api.on() call without a literal hook name');

assert.ok(Object.keys(versions).length > 0 && registered.length > 0);
for (const [version, known] of Object.entries(versions)) {
  for (const hook of registered) {
    assert.ok(known.includes(hook), `OpenClaw ${version} does not know the hook "${hook}"`);
  }
}

// Recall runs in one hook, registered once.
assert.equal(registered.filter((h) => h === 'before_prompt_build').length, 1);
assert.ok(!registered.includes('before_agent_start'));

// skill.json lists the hooks for hosts and docs; the names must be real too.
const skill = JSON.parse(readFileSync(join(ROOT, 'skill.json'), 'utf8'));
const listed = Object.keys(skill.openclaw?.hooks ?? skill.metadata?.openclaw?.hooks ?? skill.hooks ?? {});
assert.ok(listed.length > 0, 'skill.json lists no hooks');
for (const hook of listed) assert.ok(registered.includes(hook), `skill.json lists "${hook}", which is not registered`);

const manifest = JSON.parse(readFileSync(join(ROOT, 'openclaw.plugin.json'), 'utf8'));
assert.deepEqual(manifest.contracts.conversationAccess, ['read']);

console.log(`ok - ${registered.length} hooks known to OpenClaw ${Object.keys(versions).join(', ')}`);
