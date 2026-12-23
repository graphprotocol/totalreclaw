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
const FILES = {
  'guard.ts': 'mcp/src/forget/guard.ts',
  'sweep.ts': 'mcp/src/forget/sweep.ts',
  'submit-outcome.ts': 'mcp/src/forget/submit-outcome.ts',
  'recent-writes.ts': 'mcp/src/subgraph/recent-writes.ts',
};
const check = process.argv.includes('--check');

const header = (path) =>
  `// GENERATED from ${path} by skill/scripts/sync-forget.mjs. Do not edit.\n`;

/** An import of another copied file stays one; every other relative import points at the shims. */
const rewrite = (source) =>
  source.replace(/from '\.\.?\/(?:[^']*\/)?([^'\/]+)\.js'/g, (_match, name) =>
    `from './${`${name}.ts` in FILES ? name : 'shims'}.js'`,
  );

// Until the MCP forget is on main (#990) there is nothing to compare with.
// TODO(#934): drop this with that merge.
if (check && !existsSync(join(ROOT, 'mcp/src/forget'))) {
  console.log('sync-forget: mcp/src/forget is not on this branch yet, nothing checked');
  process.exit(0);
}

const stale = [];
for (const [name, path] of Object.entries(FILES)) {
  const source = join(ROOT, path);
  if (!existsSync(source)) {
    console.error(`sync-forget: ${source} is missing`);
    process.exit(1);
  }
  const target = join(ROOT, 'skill/plugin/forget', name);
  const wanted = header(path) + rewrite(readFileSync(source, 'utf8'));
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
