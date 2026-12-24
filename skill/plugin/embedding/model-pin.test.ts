/**
 * The real transformers library, with a download that only records: every
 * address it asks for names the pinned commit. Fails when a later version of
 * the library has no `env.fetch` or asks in another form.
 */
import * as transformers from '@huggingface/transformers';
import { pinModelDownloads } from './embedding.js';

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const id = 'onnx-community/harrier-oss-v1-270m-ONNX';
const revision = 'd59c919d0159aea2c19ed7d04288fcdd048d0f9c';
const asked: string[] = [];
const record = async (url: unknown): Promise<Response> => {
  asked.push(String(url));
  return new Response('not found', { status: 404 });
};
globalThis.fetch = record as typeof fetch;
const env = transformers.env as unknown as Record<string, unknown>;
assert(typeof env.fetch === 'function', 'the library has env.fetch');
env.fetch = record;
env.useFSCache = false;
env.useBrowserCache = false;
env.allowLocalModels = false;

pinModelDownloads(env, { hfId: id, revision } as Parameters<typeof pinModelDownloads>[1]);
const once = env.fetch;
pinModelDownloads(env, { hfId: id, revision } as Parameters<typeof pinModelDownloads>[1]);
assert(env.fetch === once, 'a second load does not wrap it again');

await transformers.AutoTokenizer.from_pretrained(id).catch(() => {});
await transformers.AutoModel.from_pretrained(id, { dtype: 'q4' }).catch(() => {});

const names = (file: string): boolean => asked.some((u) => u.includes(`/${file}`));
assert(names('tokenizer_config.json') && names('config.json'), `the load asks for the model files (${asked.length} requests)`);
const other = asked.filter((u) => !u.includes(`/${id}/resolve/${revision}/`));
assert(other.length === 0, `every address names the pinned commit (${other.slice(0, 3).join(' ')})`);

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
