/** Old cached model files move to the pinned commit only with the known content. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { moveOldModelFiles } from './model-cache-move.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-model-move-'));
const at = (...p: string[]): string => path.join(cache, 'org/model', ...p);
const write = (p: string, s: string): void => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
};
const hashes = { 'config.json': sha('config'), 'onnx/weights': sha('weights'), 'missing.json': sha('x') };
write(at('config.json'), 'config');
write(at('onnx/weights'), 'other weights');
await moveOldModelFiles(cache, 'org/model', 'abc', hashes);
assert(fs.readFileSync(at('abc', 'config.json'), 'utf8') === 'config' && !fs.existsSync(at('config.json')), 'a known file is moved');
assert(fs.existsSync(at('onnx/weights')) && !fs.existsSync(at('abc', 'onnx/weights')), 'another content stays and is not moved');
assert(!fs.existsSync(at('abc', 'missing.json')), 'a missing file is skipped');

write(at('config.json'), 'config');
write(at('abc', 'config.json'), 'already here');
await moveOldModelFiles(cache, 'org/model', 'abc', hashes);
assert(fs.readFileSync(at('abc', 'config.json'), 'utf8') === 'already here', 'a pinned file is not replaced');
await moveOldModelFiles(path.join(cache, 'none'), 'org/model', 'abc', hashes);
assert(!fs.existsSync(path.join(cache, 'none')), 'no cache: nothing is made');

fs.rmSync(cache, { recursive: true, force: true });
console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
