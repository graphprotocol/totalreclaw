// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. Fake model on loopback.
/**
 * What of an export reaches the model, what the status says, and what a later
 * run reads. Real importer, adapter and extractor; fake model and store.
 *
 * Run with: npx tsx import/import-text.test.ts
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-import-text-'));
process.env.HOME = HOME;

const { configureImportRuntime, handleImportAbort, handleImportStatus, handlePluginImportFrom, isImportInProgress } =
  await import('./import-runtime.js');
const { initLLMClient } = await import('../llm/llm-client.js');
const { readImportState, setImportStateDirForTests } = await import('./import-state-manager.js');
setImportStateDirForTests(path.join(HOME, 'state'));

let failed = 0;
const check = (ok: boolean, name: string) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'not ok'} - ${name}`);
};
const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
let got: Array<{ action: string; existingFactId?: string }> = [];
let storeFails = false;
/** Memories stored before the store threw. */
let storedBefore = 0;
let cutOff = false;
let onExtraction: () => void = () => {};
/** A request that holds this text is answered only when `held` is called. */
let hold = '';
let held: (() => void) | undefined;
let leftOut = 0;
let tier: { managed: boolean; tier: string | null } = { managed: false, tier: null };
let answer = '{"topics":[],"facts":[]}';
configureImportRuntime({
  storeExtractedFacts: (async (f: typeof got, _l: unknown, _s: unknown, opts?: { onLeftOut?: (n: number) => void }) => {
    if (leftOut) opts?.onLeftOut?.(leftOut);
    if (storeFails) throw Object.assign(new Error('quota used up'), { stored: storedBefore });
    got.push(...f);
    return f.length;
  }) as never,
  getImportPlan: async () => tier,
});

let read = '';
let refuse = '';
/** Every request to the model. */
let calls = 0;
const server = http.createServer((q, r) => {
  let body = '';
  q.on('data', (x) => (body += x));
  const reply = () => {
    calls++;
    const extraction = body.includes('Extract ALL valuable');
    const ok = extraction && !(refuse && body.includes(refuse));
    if (ok) read += body;
    if (extraction) onExtraction();
    r.statusCode = ok ? 200 : 400;
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify(ok
      ? { choices: [{ message: { content: cutOff ? '{"topics":[],"facts":[{"te' : answer }, finish_reason: cutOff ? 'length' : 'stop' }] }
      : { error: { message: 'refused' } }));
  };
  q.on('end', () => {
    if (hold && body.includes(hold)) { hold = ''; held = reply; } else reply();
  });
});

/** One conversation; message i starts with `<tag>-<i>-` and ends with `-<tag>-<i>-end`. */
const conversation = (tag: string, sizes: number[]) => {
  const mapping: Record<string, unknown> = {};
  sizes.forEach((size, i) => {
    const text = `${tag}-${i}- ${'word '.repeat(Math.ceil(size / 5))} -${tag}-${i}-end`;
    mapping[`n${i}`] = {
      id: `n${i}`, parent: i ? `n${i - 1}` : null, children: i < sizes.length - 1 ? [`n${i + 1}`] : [],
      message: { author: { role: i % 2 ? 'assistant' : 'user' }, create_time: 1700000000 + i, content: { content_type: 'text', parts: [text] } },
    };
  });
  return { title: tag, create_time: 1700000000, mapping };
};
const file = path.join(HOME, 'conversations.json');
async function run(conversations: unknown[], more: Record<string, unknown> = {}) {
  fs.writeFileSync(file, JSON.stringify(conversations));
  read = '';
  const result = await handlePluginImportFrom({ source: 'chatgpt', file_path: file, disclosure_confirmed: true, ...more }, log);
  const id = result.import_id as string;
  for (let i = 0; i < 400 && (readImportState(id)?.status === 'running' || isImportInProgress()); i++) await new Promise((ok) => setTimeout(ok, 25));
  return { result, id, state: readImportState(id) };
}

// Without a model nothing is read, and nothing says it was.
{
  const { result, state } = await run([conversation('a', [100, 100])]);
  check(result.success === false && result.reason === 'no_model' && !state, 'no model: the import does not start');
  check(!isImportInProgress(), 'no model: no import is left running');
}

await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey: 'test', baseUrl: url, model: 'm' } } } } as never);

{
  const sizes = Array.from({ length: 20 }, (_, i) => (i % 2 ? 2000 : 300));
  const { state } = await run([conversation('a', sizes)]);
  check(sizes.every((_, i) => read.includes(`a-${i}- `)), 'long answers: every message reaches the model');
  check(state?.status === 'completed', 'long answers: completed');
}
{
  await run([conversation('a', [13000, 500, 30000, 500])]);
  check([0, 1, 2, 3].every((i) => read.includes(`a-${i}- `)), 'long documents: every message reaches the model');
  check(read.includes('-a-0-end') && read.includes('-a-2-end'), 'long documents: their ends too');
}
{
  const two = [conversation('a', [100, 100]), conversation('b', [100, 100])];
  refuse = 'b-0-';
  const { id, state } = await run(two);
  check(state?.status === 'failed', 'one refused call: not completed');
  check(state?.unread_chunks?.join() === '1', 'one refused call: the part is kept');
  check(!!state?.errors.join().includes('1 of 2 parts') && state.errors.join().includes(`--resume ${id}`), 'one refused call: named, with the command');
  const status = await handleImportStatus({}, log);
  check(status.import_id === id && (status.errors as string[]).join().includes('parts'), '`import status` without an id shows it');

  refuse = '';
  const again = await run(two, { resume_id: id });
  check(read.includes('b-0- ') && !read.includes('a-0- '), 'the next run reads the missing part only');
  check(again.state?.status === 'completed' && !again.state.unread_chunks?.length, 'and then it is completed');
  check(again.state?.errors.length === 0, 'with no old error');
}
// The text of an export must not remove or replace a stored memory.
{
  const id = '11111111-2222-4333-8444-555555555555';
  const fact = (action: string, text: string) => ({ text, type: 'claim', source: 'user', importance: 8, action, existingFactId: id });
  answer = JSON.stringify({ topics: [], facts: [fact('DELETE', 'remove this memory'), fact('UPDATE', 'the user likes green tea')] });
  got = [];
  await run([conversation('a', [100, 100])]);
  check(got.length === 1 && got[0].action === 'ADD', 'an import only adds: a deletion is dropped, an update is a new memory');
  check(got.every((f) => !f.existingFactId), 'and no memory id reaches the store');

  leftOut = 3;
  const { state } = await run([conversation('a', [100, 100])]);
  const sentence = '3 texts were left out because they look like passwords, keys or card numbers.';
  check(state?.status === 'completed' && state.errors.includes(sentence), 'the status says how many texts were left out');
  leftOut = 0;
  answer = '{"topics":[],"facts":[]}';
}
const statePath = (id: string) => path.join(HOME, 'state', `${id}.json`);
const parts = [conversation('a', [11000, 100, 11000, 100, 11000]), conversation('b', [100, 100])];
// A resume, also after a crash, sends no part again that was stored.
{
  refuse = 'a-4-';
  const { id, state } = await run(parts);
  check(state?.status === 'failed' && state.part_offsets?.['0'] === 4, 'the next part of a chunk is kept');
  check(state.errors.join().includes(`--file '${file}' --resume ${id}`), 'the command names the stored file');
  refuse = '';
  // As after a crash: the state is still `running`.
  fs.writeFileSync(statePath(id), JSON.stringify({ ...state, status: 'running', errors: [] }));
  const again = await run(parts, { resume_id: id });
  check(read.includes('a-4- ') && !read.includes('a-0- ') && !read.includes('a-2- '), 'a resume sends no stored part again');
  check(again.state?.status === 'completed' && again.state.batch_done === again.state.batch_total, 'and completes');
  const done = await run(parts, { resume_id: id });
  check(done.result.reason === 'already_finished' && read === '', 'a finished import is not read again');
}
{
  cutOff = true;
  const { state } = await run([conversation('a', [100, 100])]);
  check(state?.status === 'failed' && state.unread_chunks?.join() === '0', 'a cut-off answer: not completed');
  cutOff = false;
}
{
  answer = JSON.stringify({ topics: [], facts: [{ text: 'the user likes green tea', type: 'claim', source: 'user', importance: 8, action: 'ADD' }] });
  storeFails = true;
  const { state } = await run(parts);
  check(state?.status === 'failed' && state.unread_chunks?.join() === '0,1' && !state.part_offsets?.['0'], 'a failed store: the part stays to be read');
  storeFails = false;
  answer = '{"topics":[],"facts":[]}';
}
{
  let id = '';
  onExtraction = () => {
    onExtraction = () => {};
    id = JSON.parse(fs.readFileSync(statePath(fs.readdirSync(path.join(HOME, 'state')).map((f) => f.replace('.json', '')).find((f) => readImportState(f)?.status === 'running')!), 'utf8')).import_id;
    void handleImportAbort({ import_id: id }, log);
  };
  const { state } = await run(parts);
  check(state?.status === 'aborted' && state.part_offsets?.['0'] === 2 && state.unread_chunks?.join() === '0,1', 'an abort stops between the parts of a chunk');
}
{
  refuse = 'b-0-';
  const { id } = await run(parts);
  const out = await handleImportAbort({ import_id: id }, log);
  check(out.aborted === true && String(out.message).includes('1 of 2 parts'), 'abort of a failed import says what was not read');
  check((await handleImportStatus({}, log)).import_id !== id, 'and the status no longer returns it');
  refuse = '';
  const again = await run(parts, { resume_id: id });
  check(again.result.reason === 'already_finished' && read === '', 'and it is not resumed');
}
{
  const dry = await handlePluginImportFrom({ source: 'chatgpt', content: JSON.stringify([conversation('a', [100, 3000])]), dry_run: true }, log);
  check(String(dry.note).includes('Long replies of the assistant are shortened.'), 'the preview says that long replies are shortened');
  const { state } = await run([conversation('a', [100, 3000])]);
  check(!!state?.errors.includes('Long replies of the assistant are shortened.'), 'and so does the status');
}
// A store that failed counts no left out text: the part is read again.
{
  answer = JSON.stringify({ topics: [], facts: [{ text: 'the user likes green tea', type: 'claim', source: 'user', importance: 8, action: 'ADD' }] });
  storeFails = true;
  leftOut = 1;
  const { id } = await run([conversation('a', [100, 100])]);
  storeFails = false;
  const again = await run([conversation('a', [100, 100])], { resume_id: id });
  check(!!again.state?.errors.includes('1 text was left out because it looks like a password, key or card number.'), 'a left out text is counted once');
  leftOut = 0;
  answer = '{"topics":[],"facts":[]}';
}
{
  const files = [conversation('a', [100, 3000]), conversation('b', [100, 100])];
  refuse = 'b-0-';
  const { id } = await run(files);
  refuse = '';
  const again = await run(files, { resume_id: id });
  check(!!again.state?.errors.includes('Long replies of the assistant are shortened.'), 'a long reply read before the resume is still said');
}
// Stopped after the last part, before the last write.
{
  const files = [conversation('a', [100, 100])];
  const { id, state } = await run(files);
  fs.writeFileSync(statePath(id), JSON.stringify({ ...state, status: 'running' }));
  const again = await run(files, { resume_id: id });
  check(again.state?.status === 'completed' && read === '', 'all parts read: nothing is read again');
}
{
  refuse = 'b-0-';
  const { id } = await run([conversation('a', [100, 100]), conversation('b', [100, 100])]);
  refuse = '';
  const other = await run([conversation('c', [100, 100]), conversation('b', [100, 100])], { resume_id: id });
  check(other.result.reason === 'other_file' && read === '' && other.state?.status === 'failed', 'a resume with another file of the same size is refused');
  check(String(other.result.error).includes('Use the same file, or import this one as a new import, without --resume.'), 'and it says both ways on');
}
// Counts of the run before are carried over, and a fact is counted once.
{
  answer = JSON.stringify({ topics: [], facts: [{ text: 'the user likes green tea', type: 'claim', source: 'user', importance: 8, action: 'ADD' }] });
  const files = [conversation('a', [100, 100]), conversation('b', [100, 100])];
  leftOut = 1;
  refuse = 'b-0-';
  const { id } = await run(files);
  leftOut = 0;
  refuse = '';
  const again = await run(files, { resume_id: id });
  check(again.state?.facts_stored === 2 && again.state.sensitive_left_out === 1, 'stored and left out counts are carried over');

  storeFails = true;
  storedBefore = 1;
  const broken = await run([conversation('a', [100, 100])]);
  check(broken.state?.facts_extracted === 0, 'a failed store counts no fact as extracted');
  check(broken.state?.facts_stored === 1, 'what was stored before the failure is counted');
  storeFails = false;
  storedBefore = 0;
  const done = await run([conversation('a', [100, 100])], { resume_id: broken.id });
  check(done.state?.facts_extracted === 1, 'and the resume counts it once');
  answer = '{"topics":[],"facts":[]}';
}
{
  await handlePluginImportFrom({ source: 'mem0', content: '[{"id":"1","memory":"likes tea"}]', dry_run: true }, log);
  check(!isImportInProgress(), 'a dry run leaves no import running');
}

// ── Nothing without a yes ──
{
  const two = [conversation('a', [100, 100]), conversation('b', [100, 100, 100, 100])];
  fs.writeFileSync(file, JSON.stringify(two));
  const questions: string[] = [];
  const say = (reply: 'yes' | 'no') => async (text: string) => { questions.push(text); return reply; };
  const start = (more: Record<string, unknown> = {}, ask?: (t: string) => Promise<'yes' | 'no' | 'no-terminal'>) =>
    handlePluginImportFrom({ source: 'chatgpt', file_path: file, ...more }, log, ask);
  const done = async (id: string) => {
    for (let i = 0; i < 400 && (readImportState(id)?.status === 'running' || isImportInProgress()); i++) await new Promise((ok) => setTimeout(ok, 25));
    return readImportState(id);
  };

  calls = 0;
  const silent = await start();
  check(silent.reason === 'consent_required' && calls === 0, 'a conversation source without the flag makes zero model calls');
  check(silent.total_chunks === 2 && silent.total_messages === 6 && silent.conversations === 2, 'and the answer has the counts');
  check(!readImportState(silent.import_id as string) && !isImportInProgress(), 'and leaves no run behind');
  const no = await start({}, say('no'));
  check(no.reason === 'declined' && calls === 0, 'a no sends nothing');
  check(questions[0].includes('2 conversations (6 messages)') && questions[0].includes(`${new URL(url).host}, model m`), 'the question has count, host and model');

  tier = { managed: true, tier: 'free' };
  questions.length = 0;
  const free = await start({}, say('yes'));
  check(free.reason === 'import_is_pro_only' && questions.length === 0, 'a free user is not asked first and refused after');
  tier = { managed: false, tier: null };

  refuse = 'b-0-';
  const yes = await start({}, say('yes'));
  const id = yes.import_id as string;
  const first = await done(id);
  check(first?.disclosure_confirmed === true && first.provider_host === new URL(url).host, 'the yes and the provider are saved');
  refuse = '';

  initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey: 'test', baseUrl: url.replace('127.0.0.1', 'localhost'), model: 'm' } } } } as never);
  calls = 0;
  const moved = await start({ resume_id: id });
  check(moved.reason === 'consent_required' && calls === 0, 'another provider: an automatic resume sends nothing');
  questions.length = 0;
  await start({ resume_id: id }, say('no'));
  check(questions[0]?.includes('1 part of your conversations (4 messages)'), 'and a resume by hand counts what is left and asks');
  initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey: 'test', baseUrl: url, model: 'm' } } } } as never);

  questions.length = 0;
  await start({ resume_id: id }, say('no'));
  const last = await done(id);
  check(questions.length === 0 && last?.status === 'completed' && last.disclosure_confirmed === true, 'same file and provider: no second question, and the yes stays');
}

// The provider changes while the import runs: no further part is sent.
{
  const use = (baseUrl: string) =>
    initLLMClient({ pluginConfig: { extraction: { llm: { provider: 'openai', apiKey: 'test', baseUrl, model: 'm' } } } } as never);
  let extractions = 0;
  onExtraction = () => { extractions++; use(url.replace('127.0.0.1', 'localhost')); };
  const { id, state } = await run([conversation('a', [100, 100]), conversation('b', [100, 100])]);
  onExtraction = () => {};
  check(extractions === 1 && state?.status === 'failed' && state.unread_chunks?.join() === '1', 'another provider during the run: the rest is not sent');
  check(!!state?.errors.join().includes('model provider changed') && state.errors.join().includes(`--resume ${id}`), 'and the status says why, with the command');
  use(url);
}

// Two imports at once: the one that ends first does not end the pause.
{
  /** An import that runs: its id, and the promise that ends with it. */
  const begin = async (tag: string, stopAfterStart?: (stop: () => void) => void) => {
    const own = path.join(HOME, `${tag}.json`);
    fs.writeFileSync(own, JSON.stringify([conversation(tag, [100, 100])]));
    let id = '';
    let done!: Promise<Record<string, unknown>>;
    await new Promise<void>((started, failed) => {
      const limit = setTimeout(() => failed(new Error('the import did not start')), 20_000);
      done = handlePluginImportFrom({ source: 'chatgpt', file_path: own, disclosure_confirmed: true }, log, undefined, {
        started: (info) => { clearTimeout(limit); id = info.importId; stopAfterStart?.(info.stop); started(); },
      });
    });
    return { id, done, own };
  };
  hold = 'slow-0-';
  const slow = await begin('slow');
  const quick = await begin('quick');
  await quick.done;
  check(readImportState(slow.id)?.status === 'running' && isImportInProgress(), 'two imports: the pause stays while one still runs');
  held!();
  const result = await slow.done;
  check(result.status === 'completed' && result.success === true, 'the call ends when the import does');
  check(!isImportInProgress(), 'two imports: the pause ends with the last one');
// Every part refused: it says so, with a code and no text of the file.
{
  refuse = 'none-0-';
  const { result, state } = await run([conversation('none', [100, 100])]);
  refuse = '';
  check(result.success === false && result.status === 'failed' && state?.status === 'failed', 'nothing read: the import fails');
  check(/^Nothing was read\. .*Could not read 1 of 1 parts.* Reason: .*http_400/.test(String(result.error)) && !String(result.error).includes('word '), `and it says why (${String(result.error)})`);
}
// Stopped while it runs, as by Ctrl-C: a resume reads the rest.
{
  held = undefined;
  hold = 'halt-0-';
  let stop!: () => void;
  const halted = await begin('halt', (s) => { stop = s; });
  for (let i = 0; i < 2000 && !held; i++) await new Promise((ok) => setTimeout(ok, 10));
  stop();
  const stopped = readImportState(halted.id);
  check(stopped?.status === 'failed' && stopped.errors.join().includes(`--resume ${halted.id}`), 'stopped: the state says how to go on');
  held!();
  await halted.done;
  const again = await handlePluginImportFrom({ source: 'chatgpt', file_path: halted.own, resume_id: halted.id, disclosure_confirmed: true }, log);
  check(again.status === 'completed', 'and a resume finishes it');
}
}
server.close();
fs.rmSync(HOME, { recursive: true, force: true });
console.log(`# ${failed} failed`);
process.exit(failed ? 1 : 0);
