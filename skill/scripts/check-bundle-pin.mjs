#!/usr/bin/env node
/**
 * Refuses a publish of the plugin without the hash of its release's embedder
 * manifest (the publish workflow writes it). Usage: check-bundle-pin.mjs [file]
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = process.argv[2] ?? fileURLToPath(new URL('../plugin/embedding/bundle-pin.ts', import.meta.url));

if (!/^export const BUNDLE_MANIFEST_SHA256 = '[0-9a-f]{64}';$/m.test(fs.readFileSync(file, 'utf8'))) {
  console.error(`check-bundle-pin: no manifest hash in ${file}; publish through the npm-publish workflow`);
  process.exit(1);
}
console.log('check-bundle-pin: OK');
