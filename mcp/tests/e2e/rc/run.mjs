#!/usr/bin/env node
/** `node tests/e2e/rc/run.mjs write pin` - the named areas share one fresh account. */
import { run } from './lib.mjs';
const areas = [];
for (const name of process.argv.slice(2)) areas.push({ name, default: (await import(`./area-${name}.mjs`)).default });
process.exit(await run(areas));
