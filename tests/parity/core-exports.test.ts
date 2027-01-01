/**
 * The names the WASM build of core exports, against a frozen list.
 *
 * A new export fails here until it is added to the list, so that it is seen in
 * review: the name check (scripts/check-unkeyed-names.py) cannot see an unkeyed
 * function that comes back under a new name.
 *
 * Run: npx tsx core-exports.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const wasm = createRequire(import.meta.url)(
  join(here, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'),
) as Record<string, unknown>;

// wasm-bindgen's own helpers, by name. Any other name with underscores is an export.
const own = (name: string): boolean => !/^__(wbg|wbindgen)_|^__wrap$|^__destroy_into_raw$/.test(name);

const names: string[] = [];
for (const [name, value] of Object.entries(wasm)) {
  if (!own(name)) continue;
  names.push(name);
  if (typeof value !== 'function') continue;
  for (const member of Object.getOwnPropertyNames(value)) {
    if (own(member) && !['length', 'name', 'prototype', 'arguments', 'caller'].includes(member)) names.push(`${name}.${member}`);
  }
  for (const member of Object.getOwnPropertyNames(value.prototype ?? {})) {
    if (own(member) && !['constructor', 'free'].includes(member)) names.push(`${name}.${member}`);
  }
}

const list = join(here, 'fixtures', 'core-exports.json');
const frozen: string[] = JSON.parse(readFileSync(list, 'utf8')).wasm;
assert.deepEqual(names.filter((n) => !frozen.includes(n)).sort(), [], 'new export: add it to core-exports.json');
assert.deepEqual(frozen.filter((n) => !names.includes(n)).sort(), [], 'gone: remove it from core-exports.json');
assert.deepEqual(names.filter((n) => /approve|allowance|permit/i.test(n)), [], 'core must build no token approval: a session key would let its fees be paid from one');
console.log(`ok - ${names.length} WASM exports, all in the frozen list`);
