#!/usr/bin/env node
/**
 * The plugin and the MCP server forget the same way (#934). MCP holds the
 * source; this copies it into skill/plugin/forget/. Only the imports change:
 * everything the files take from MCP comes from the plugin's `shims.ts`.
 *
 *   node skill/scripts/sync-forget.mjs           write the copies
 *   node skill/scripts/sync-forget.mjs --check   fail when a copy differs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const FILES = ['guard.ts', 'sweep.ts', 'submit-outcome.ts'];
const check = process.argv.includes('--check');

const header = (name) =>
  `// GENERATED from mcp/src/forget/${name} by skill/scripts/sync-forget.mjs. Do not edit.\n`;

/** Relative imports outside the copied files point at the shims. */
const rewrite = (source) =>
  source.replace(/from '(\.\.?\/[^']+)'/g, (match, path) =>
    FILES.includes(`${path.slice(2).replace(/\.js$/, '')}.ts`) && path.startsWith('./') ? match : "from './shims.js'",
  );

const stale = [];
for (const name of FILES) {
  const source = join(ROOT, 'mcp/src/forget', name);
  if (!existsSync(source)) {
    console.error(`sync-forget: ${source} is missing`);
    process.exit(1);
  }
  const target = join(ROOT, 'skill/plugin/forget', name);
  const wanted = header(name) + rewrite(readFileSync(source, 'utf8'));
  if (check) {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== wanted) stale.push(name);
  } else {
    writeFileSync(target, wanted);
  }
}
if (stale.length > 0) {
  console.error(`sync-forget: out of date: ${stale.join(', ')}. Run node skill/scripts/sync-forget.mjs`);
  process.exit(1);
}
