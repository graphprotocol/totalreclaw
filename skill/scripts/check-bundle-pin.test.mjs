// node skill/scripts/check-bundle-pin.test.mjs
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-bundle-pin.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-pin-'));
const run = (pin) => {
  const file = path.join(dir, 'bundle-pin.ts');
  fs.writeFileSync(file, `export const BUNDLE_MANIFEST_SHA256 = '${pin}';\n`);
  return spawnSync(process.execPath, [script, file]).status;
};
try {
  assert.equal(run(''), 1, 'an empty pin is refused');
  assert.equal(run('abc'), 1, 'so is one that is not a hash');
  assert.equal(run('a'.repeat(64)), 0, 'a hash passes');
  console.log('ok - check-bundle-pin');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
