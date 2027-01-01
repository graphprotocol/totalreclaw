/** The embedding library's usage reports are switched off before it loads. */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const VAR = 'ORT_DISABLE_TELEMETRY';
const env = process['env'];

delete env[VAR];
await import('./embedding.js');
assert(env[VAR] === '1', 'loading the embedding module sets it, before any model load');

const { switchOffEmbeddingUsageReports } = await import('../config.js');
env[VAR] = 'true';
switchOffEmbeddingUsageReports();
assert(env[VAR] === 'true', 'a value that is set already is not written over here');
env[VAR] = '';
switchOffEmbeddingUsageReports();
assert(env[VAR] === '1', 'an empty value counts as unset');

// The library is loaded through loadEmbedder, and only embedding.ts calls it.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sources = (readdirSync(root, { recursive: true }) as string[]).filter(
  (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'pocv2-e2e-test.ts' && !/(^|\/)(node_modules|dist)\//.test(f),
);
// Comment lines are not code.
const code = (f: string): string => readFileSync(path.join(root, f), 'utf8').replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
const having = (pattern: RegExp): string[] => sources.filter((f) => pattern.test(code(f)));
const callers = having(/\bloadEmbedder\(/).filter((f) => f !== path.join('embedding', 'embedder-loader.ts'));
assert(callers.join() === path.join('embedding', 'embedding.ts'), `only embedding.ts loads it (${callers.join()})`);
const direct = having(/(from |import\(|require\()\s*['"](@huggingface\/transformers|onnxruntime[^'"]*)['"]/);
assert(direct.length === 0, `no file imports the library itself (${direct.join()})`);

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
