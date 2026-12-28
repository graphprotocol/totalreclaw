#!/usr/bin/env node
/**
 * Code that the OpenClaw plugin and the MCP server must share is written once
 * and copied by this script:
 *
 * - forget (#934), the check for sensitive data (#1095), the capture lock
 *   (#1035) and the reader of a record's owner: MCP holds the source, the copy
 *   goes into skill/plugin/forget/. Only the imports change: everything the
 *   files take from MCP comes from the plugin's `shims.ts`.
 * - the sign-in with the relay: MCP holds the source, an unchanged copy goes
 *   into skill/plugin/billing/.
 * - the group rule: the plugin holds the source, an unchanged copy goes into
 *   mcp/src/chat-groups/.
 *
 *   node skill/scripts/sync-forget.mjs           write the copies
 *   node skill/scripts/sync-forget.mjs --check   fail when a copy differs
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const FILES = {
  'guard.ts': 'mcp/src/forget/guard.ts',
  'own-notes.ts': 'mcp/src/forget/own-notes.ts',
  'ledger.ts': 'mcp/src/forget/ledger.ts',
  'sweep.ts': 'mcp/src/forget/sweep.ts',
  'submit-outcome.ts': 'mcp/src/forget/submit-outcome.ts',
  'recent-writes.ts': 'mcp/src/subgraph/recent-writes.ts',
  'fact-owner.ts': 'mcp/src/subgraph/fact-owner.ts',
  'capture-state.ts': 'mcp/src/capture/capture-state.ts',
  'pii-check.ts': 'mcp/src/pii-check.ts',
  'protected-target.ts': 'mcp/src/subgraph/protected-target.ts',
};
const TO_MCP = {
  'mcp/src/chat-groups/closed.ts': 'skill/plugin/chat-groups/closed.ts',
  'mcp/src/chat-groups/decide.ts': 'skill/plugin/chat-groups/decide.ts',
  'mcp/src/chat-groups/files.ts': 'skill/plugin/chat-groups/files.ts',
  'mcp/src/chat-groups/owner-list.ts': 'skill/plugin/chat-groups/owner-list.ts',
};
const TO_PLUGIN = {
  'skill/plugin/billing/relay-login.ts': 'mcp/src/relay-login.ts',
};
const check = process.argv.includes('--check');

const header = (path) =>
  `// GENERATED from ${path} by skill/scripts/sync-forget.mjs. Do not edit.\n`;

/** An import of another copied file stays one; every other relative import points at the shims. */
const rewrite = (source) =>
  source.replace(/from '\.\.?\/(?:[^']*\/)?([^'\/]+)\.js'/g, (_match, name) =>
    `from './${`${name}.ts` in FILES ? name : 'shims'}.js'`,
  );

const copies = [
  ...Object.entries(FILES).map(([name, from]) => [`skill/plugin/forget/${name}`, from, rewrite]),
  ...Object.entries(TO_PLUGIN).map(([to, from]) => [to, from, (source) => source]),
  ...Object.entries(TO_MCP).map(([to, from]) => [to, from, (source) => source]),
];

const stale = [];
for (const [to, from, change] of copies) {
  const source = join(ROOT, from);
  if (!existsSync(source)) {
    console.error(`sync-forget: ${source} is missing`);
    process.exit(1);
  }
  const target = join(ROOT, to);
  const wanted = header(from) + change(readFileSync(source, 'utf8'));
  if (check) {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== wanted) stale.push(to);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, wanted);
  }
}
if (stale.length > 0) {
  console.error(`sync-forget: out of date: ${stale.join(', ')}. Run node skill/scripts/sync-forget.mjs`);
  process.exit(1);
}
