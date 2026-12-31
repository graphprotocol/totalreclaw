// scanner-sim: allow — test only, excluded from the npm tarball by `!**/*.test.ts`. It sets env vars, starts itself as a child and mocks the network.
/**
 * #970: only the gateway process resumes an import or starts the background
 * poller, and an import has at most one running copy.
 *
 * Runs the real `register()`, the real command actions and the real import
 * handler, with a mocked network and a temporary HOME. Each case runs in its
 * own child process, because setup runs once per process.
 *
 * Run with: npx tsx import/import-resume.test.ts
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const IMPORT_ID = 'import-970';
const EXPORT = JSON.stringify([{
  title: 'tea',
  mapping: {
    a: { id: 'a', message: { author: { role: 'user' }, content: { parts: ['I like green tea a lot.'] }, create_time: 1 }, parent: null, children: ['b'] },
    b: { id: 'b', message: { author: { role: 'assistant' }, content: { parts: ['Noted.'] }, create_time: 2 }, parent: 'a', children: [] },
  },
}]);

const ACTIONS: Record<string, unknown[]> = {
  'import status': [{ json: true }],
  'import abort': ['no-such-import', { json: true }],
  upgrade: [{ json: true }],
  'import from': ['mem0', { content: '[{"id":"1","memory":"the user likes tea"}]', dryRun: true, json: true }],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

// ── child: the whole plugin, as the CLI or as the gateway loads it ──────────
async function pluginChild(mode: string): Promise<void> {
  let pollerTimers = 0;
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number, ...a: unknown[]) => {
    if (ms === 60_000) pollerTimers++;
    return realInterval(fn, ms, ...a);
  }) as typeof setInterval;
  const realTimeout = globalThis.setTimeout;
  // The poller's first tick is armed with setTimeout and then sets the interval.
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...a: unknown[]) =>
    realTimeout(fn, ms && ms >= 1000 && ms <= 30_000 ? 10 : ms, ...a)) as typeof setTimeout;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // A relay without sign-in.
    if (String(url).includes('/v1/auth/')) return new Response('{}', { status: 404 });
    if (url.includes('/v1/billing/status')) {
      return json({ tier: process.env.TEST_PLAN ?? 'pro', chain_id: 100, data_edge_address: '0x' + '2'.repeat(40) });
    }
    if (url.includes('/v1/billing/checkout')) return json({ checkout_url: 'http://checkout.test' });
    if (url.includes('/v1/register')) {
      if (process.env.TEST_NO_REGISTER) throw new TypeError('fetch failed');
      return json({ user_id: 'u-test', success: true });
    }
    if (url.includes('/chat/completions') && process.env.TEST_NO_REGISTER) {
      process.stderr.write('\nmodel call\n');
      const content = JSON.stringify({ topics: ['tea'], facts: [{ text: 'The user likes green tea.', type: 'preference', importance: 8, action: 'ADD' }] });
      return json({ choices: [{ message: { content } }] });
    }
    if (url.includes('/chat/completions')) {
      process.stderr.write('\nmodel call\n');
      await sleep(900); // under 1000 ms: longer timers are shortened above
      return json({ choices: [{ message: { content: '{"topics":[],"facts":[]}' } }] });
    }
    const req = JSON.parse(String(init?.body ?? '{}'));
    return json({ data: { facts: [] } });
  }) as typeof fetch;

  let restarts = 0;
  process.on('SIGUSR2', () => restarts++);
  const { default: plugin } = await import('../index.js');
  const actions = new Map<string, (...a: unknown[]) => unknown>();
  class Cmd {
    commands: Cmd[] = [];
    constructor(readonly path: string) {}
    name(): string { return this.path.split(' ').pop()!; }
    command(n: string): Cmd {
      const c = new Cmd(`${this.path} ${n.split(' ')[0]}`.trim());
      this.commands.push(c);
      return c;
    }
    description(): this { return this; }
    option(): this { return this; }
    argument(): this { return this; }
    action(fn: (...a: unknown[]) => unknown): this { actions.set(this.path.replace(/^totalreclaw /, ''), fn); return this; }
  }
  const noop = (): void => {};
  let resumed = 0;
  const info = (m: string): void => { if (m.includes('resuming background task')) resumed++; };
  let cli: ((ctx: { program: unknown }) => unknown) | undefined;
  let service: { start: () => unknown; stop: () => unknown } | undefined;
  plugin.register({
    logger: { info, warn: noop, error: noop, debug: noop },
    config: { agents: { defaults: { model: 'openai/gpt-4.1-mini' } }, models: { providers: {} } },
    runtime: { version: '2026.12.18' },
    pluginConfig: {},
    registerTool: noop, on: noop, registerCommand: noop, registerHttpRoute: noop,
    registerService: (s: typeof service) => { service = s; },
    registerCli: (cb: (ctx: { program: unknown }) => unknown) => { cli = cb; },
  } as unknown as Parameters<typeof plugin.register>[0]);
  if (mode === 'gateway') {
    await service!.start();
  } else if (mode !== 'register only') {
    await cli!({ program: new Cmd('') });
    await actions.get(mode.startsWith('file:') ? 'import from' : mode)!(...ACTIONS[mode] ?? ['chatgpt', { file: mode.slice('file:'.length), yes: true }]);
  }
  await sleep(800);
  process.stderr.write(`\nresumed=${resumed} poller=${pollerTimers} restarts=${restarts}\n`);
  process.exit(Number(process.exitCode ?? 0));
}

// ── child: the import handler alone, one copy of one import ─────────────────
async function importChild(out: string, file: string, takenOverBy?: string, how?: string): Promise<void> {
  globalThis.fetch = (async () => {
    await sleep(700); // a slow model, so that two copies overlap
    const content = JSON.stringify({
      topics: ['tea'],
      facts: [{ text: 'The user likes green tea.', type: 'preference', importance: 8, action: 'ADD' }],
    });
    return json({ choices: [{ message: { content } }] });
  }) as typeof fetch;
  const { initLLMClient } = await import('../llm/llm-client.js');
  initLLMClient({ primaryModel: 'openai/gpt-4.1-mini' }); // as register() does
  const runtime = await import('./import-runtime.js');
  runtime.configureImportRuntime({
    getImportPlan: async () => ({ managed: true, tier: 'pro' }),
    storeExtractedFacts: async (facts) => {
      for (const f of facts) fs.appendFileSync(out, `${f.text}\n`);
      // Another process takes the import over while this chunk is stored.
      if (takenOverBy && !how) fs.writeFileSync(takenOverBy, `${process.ppid} other`);
      return facts.length;
    },
  });
  const noop = (): void => {};
  // Another process takes over, and then this copy crashes.
  const info = (m: string): void => {
    if (how === 'crash' && m.includes('extracting facts')) {
      fs.writeFileSync(takenOverBy!, `${process.ppid} other`);
      throw new Error('boom');
    }
  };
  const result = await runtime.handlePluginImportFrom(
    { source: 'chatgpt', file_path: file, resume_id: process.env.TEST_RESUME_ID ?? IMPORT_ID },
    { info, warn: noop, error: noop, debug: noop } as never,
  );
  process.once('beforeExit', () => process.stderr.write(`\nbusy=${runtime.isImportInProgress()}\n`));
  process.stderr.write(`\nstatus=${String(result.status)} reason=${String(result.reason)}\n`);
}

// ── parent ──────────────────────────────────────────────────────────────────
function makeHome(): { home: string; dir: string; file: string; state: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-970-'));
  const dir = path.join(home, '.totalreclaw');
  fs.mkdirSync(path.join(dir, 'import-state'), { recursive: true });
  // Public BIP-39 test vector.
  fs.writeFileSync(path.join(dir, 'credentials.json'), JSON.stringify({
    mnemonic: 'test test test test test test test test test test test junk',
    userId: 'u-test',
    salt: Buffer.alloc(32, 1).toString('base64'),
  }), { mode: 0o600 });
  const file = path.join(home, 'conversations.json');
  fs.writeFileSync(file, EXPORT);
  return { home, dir, file, state: path.join(dir, 'import-state', `${IMPORT_ID}.json`) };
}

function runningState(file: string): string {
  const now = new Date().toISOString();
  return JSON.stringify({
    import_id: IMPORT_ID, source: 'chatgpt', status: 'running', started_at: now, last_updated: now,
    total_chunks: 1, total_messages: 2, batch_done: 0, batch_total: 1, facts_stored: 0,
    facts_extracted: 0, dups_skipped: 0, errors: [], file_path: file, estimated_total_facts: 3,
    estimated_minutes: 1, estimated_completion_iso: now, disclosure_confirmed: true,
  });
}

function run(
  home: string,
  args: string[],
  env: Record<string, string> = {},
  watch?: (child: ReturnType<typeof spawn>, soFar: string) => void,
  ended?: (code: number | null) => void,
): Promise<string> {
  const self = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [...process.execArgv, self, ...args], {
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OPENAI_API_KEY: 'test-key',
      TOTALRECLAW_SERVER_URL: 'http://relay.test',
      TOTALRECLAW_CREDENTIALS_PATH: path.join(home, '.totalreclaw', 'credentials.json'),
      TOTALRECLAW_DISABLE_EMBEDDER_PREFETCH: '1',
      ...env,
    },
  });
  let err = '';
  child.stderr!.on('data', (d) => { err += d; watch?.(child, err); });
  child.stdout!.on('data', () => {});
  return new Promise((resolve) => child.on('close', (code) => { ended?.(code); resolve(err); }));
}

async function parent(): Promise<void> {
  let failures = 0;
  let n = 0;
  const assert = (cond: boolean, name: string, detail = ''): void => {
    n++;
    if (!cond) failures++;
    console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}${cond ? '' : ` — ${detail.slice(-500)}`}`);
  };
  const lines = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf-8').trim().split('\n').length : 0);

  // 1. Only the gateway resumes and polls.
  for (const mode of [...Object.keys(ACTIONS), 'register only', 'gateway']) {
    const { home, file, state } = makeHome();
    fs.writeFileSync(state, runningState(file));
    // A config that the plugin has to patch, so that a restart is wanted.
    fs.mkdirSync(path.join(home, '.openclaw'));
    fs.writeFileSync(path.join(home, '.openclaw', 'openclaw.json'), '{}');
    // A readable flush file of an older release (#1025).
    const flush = path.join(home, '.openclaw', 'workspace', '.totalreclaw', 'flush');
    fs.mkdirSync(flush, { recursive: true });
    const old = path.join(flush, '2026-07-01.jsonl');
    fs.writeFileSync(old, 'x\n');
    fs.chmodSync(old, 0o644);
    const err = await run(home, ['plugin', mode]);
    const told = fs.existsSync(path.join(home, '.totalreclaw', 'old-flush-files-told'));
    const tidied = (fs.statSync(old).mode & 0o777) === 0o600;
    // A command must not use up the one notice.
    assert(
      mode === 'gateway' ? tidied && told : !tidied && !told,
      `${mode}: old flush files are ${mode === 'gateway' ? 'made private and named' : 'left to the gateway'}`,
      `tidied=${tidied} told=${told}`,
    );
    assert(
      fs.existsSync(path.join(home, '.totalreclaw', 'groups-marks.json')) === (mode === 'gateway'),
      `${mode}: ${mode === 'gateway' ? 'starts' : 'does not start'} the time from which chats are read`,
    );
    const want = mode === 'gateway' ? /resumed=1 poller=1 restarts=1/ : /resumed=0 poller=0 restarts=0/;
    assert(want.test(err), `${mode}: ${mode === 'gateway' ? 'resumes the import and polls' : 'starts no background work'}`, err);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // A new user whose registration got no answer: the import is not completed.
  {
    const { home, dir, file } = makeHome();
    const credentials = path.join(dir, 'credentials.json');
    const { userId: _, ...unregistered } = JSON.parse(fs.readFileSync(credentials, 'utf-8'));
    fs.writeFileSync(credentials, JSON.stringify(unregistered));
    const states = () => fs.existsSync(path.join(dir, 'import-state'))
      ? fs.readdirSync(path.join(dir, 'import-state')).filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(fs.readFileSync(path.join(dir, 'import-state', f), 'utf-8')))
      : [];
    let code: number | null = null;
    const err = await run(home, ['plugin', `file:${file}`], { TEST_NO_REGISTER: '1' }, undefined, (c) => { code = c; });
    assert(
      code === 1 && !err.includes('model call') && !states().some((s) => s.status === 'completed'),
      'without a registration an import is refused before anything goes to the model',
      `code=${String(code)} ${JSON.stringify(states())} ${err}`,
    );
    await run(home, ['plugin', `file:${file}`]);
    assert(states().some((s) => s.status === 'completed'), 'and runs once the user is registered', JSON.stringify(states()));
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 2. Two processes, one import.
  {
    const { home, file, state } = makeHome();
    fs.writeFileSync(state, runningState(file));
    const out = path.join(home, 'stored.txt');
    const errs = await Promise.all([run(home, ['import', out, file]), run(home, ['import', out, file])]);
    assert(lines(out) === 1, `two copies at once store each fact once (stored ${lines(out)})`, errs.join(' | '));
    assert(errs.filter((e) => e.includes('reason=already_running')).length === 1, 'the second copy says that the import runs', errs.join(' | '));
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 3. A claim left by a dead or silent owner does not stop the resume.
  const dead = 2 ** 22 + 1; // above the Linux pid limit
  for (const [name, pid, ageMs, runs] of [
    ['a crashed import resumes', dead, 0, true],
    ['a claim that was not refreshed for long is void', process.pid, 60 * 60_000, true],
    ['a live owner keeps its import', process.pid, 0, false],
  ] as const) {
    const { home, dir, file, state } = makeHome();
    fs.writeFileSync(state, runningState(file));
    const claim = path.join(dir, 'import-state', `${IMPORT_ID}.claim.1`);
    fs.writeFileSync(claim, String(pid));
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(claim, when, when);
    const out = path.join(home, 'stored.txt');
    const err = await run(home, ['import', out, file]);
    assert(lines(out) === (runs ? 1 : 0), name, err);
    if (runs) {
      assert(!fs.readdirSync(path.join(dir, 'import-state')).some((f) => f.includes('.claim.')), `${name}: the claim is removed at the end`);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 4. A copy that was taken over stops at its next chunk.
  {
    const { home, dir, file, state } = makeHome();
    const [one] = JSON.parse(EXPORT);
    fs.writeFileSync(file, JSON.stringify([one, { ...one, title: 'tea again' }]));
    fs.writeFileSync(state, runningState(file));
    const out = path.join(home, 'stored.txt');
    const err = await run(home, ['import', out, file, path.join(dir, 'import-state', `${IMPORT_ID}.claim.9`)]);
    assert(lines(out) === 1, `a copy that was taken over stops at its next chunk (stored ${lines(out)})`, err);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 5. A file that is gone at the resume fails the import, and says why.
  {
    const { home, state } = makeHome();
    fs.writeFileSync(state, runningState(path.join(home, 'gone.json')));
    const err = await run(home, ['plugin', 'gateway']);
    const after = JSON.parse(fs.readFileSync(state, 'utf-8'));
    assert(after.status === 'failed' && /no longer there/.test(after.errors.join()), 'a missing import file fails the import', `${after.status} ${err}`);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 6. A copy that was taken over during its last chunk writes no final state.
  for (const how of ['store', 'crash']) {
    const { home, dir, file, state } = makeHome();
    fs.writeFileSync(state, runningState(file));
    const other = path.join(dir, 'import-state', `${IMPORT_ID}.claim.9`);
    const args = ['import', path.join(home, 'stored.txt'), file, other];
    const err = await run(home, how === 'crash' ? [...args, how] : args);
    const after = JSON.parse(fs.readFileSync(state, 'utf-8'));
    assert(after.status === 'running' && after.batch_done === 0, `taken over (${how}): the state is left to the new owner`, `${after.status} ${err}`);
    assert(/busy=false/.test(err), `taken over (${how}): this process is no longer importing`, err);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 7. An import id that is not a plain name touches no file.
  {
    const { home, dir, file } = makeHome();
    const before = fs.readFileSync(path.join(dir, 'credentials.json'), 'utf-8');
    const err = await run(home, ['import', path.join(home, 'stored.txt'), file], { TEST_RESUME_ID: '../credentials' });
    assert(/status=undefined/.test(err) && fs.readdirSync(path.join(dir, 'import-state')).length === 0, 'a path as import id is refused', err);
    assert(fs.readFileSync(path.join(dir, 'credentials.json'), 'utf-8') === before, 'the file outside is unchanged');
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 8. A state file that cannot be written leaves no claim behind.
  {
    const { home, dir, file, state } = makeHome();
    fs.mkdirSync(state); // the rename onto a folder fails
    await run(home, ['import', path.join(home, 'stored.txt'), file]);
    assert(!fs.readdirSync(path.join(dir, 'import-state')).some((f) => f.includes('.claim.')), 'no claim is left after a failed first write');
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 9. A resume fails an import only when no live copy runs it.
  for (const [name, plan, gone] of [['missing file', 'pro', true], ['free plan', 'free', false]] as const) {
    const { home, dir, file, state } = makeHome();
    fs.writeFileSync(state, runningState(gone ? path.join(home, 'gone.json') : file));
    fs.writeFileSync(path.join(dir, 'import-state', `${IMPORT_ID}.claim.1`), `${process.pid} live`);
    const err = await run(home, ['plugin', 'gateway'], { TEST_PLAN: plan });
    const after = JSON.parse(fs.readFileSync(state, 'utf-8'));
    assert(after.status === 'running', `${name}: a live copy keeps its state`, `${after.status} ${err}`);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 10. The file changed while the import waited: the resume ends it and says why.
  {
    const { home, file, state } = makeHome();
    fs.writeFileSync(state, JSON.stringify({ ...JSON.parse(runningState(file)), file_hash: '0000000000000000', unread_chunks: [0] }));
    const err = await run(home, ['plugin', 'gateway']);
    const after = JSON.parse(fs.readFileSync(state, 'utf-8'));
    assert(after.status === 'failed' && String(after.errors).includes('as a new import'), 'another file: the resume ends the import and says what to do', `${after.status} ${after.errors} ${err}`);
    fs.rmSync(home, { recursive: true, force: true });
  }

  // 11. Signals to the real command: the first lets the part end, a second ends at once.
  for (const [signal, code, twice] of [['SIGINT', 130, false], ['SIGTERM', 143, false], ['SIGINT', 130, true]] as const) {
    const { home, dir, file } = makeHome();
    const [one] = JSON.parse(EXPORT);
    fs.writeFileSync(file, JSON.stringify([one, { ...one, title: 'tea again' }]));
    let sent = false;
    let exit: number | null = null;
    const err = await run(home, ['plugin', `file:${file}`], {}, (child, text) => {
      // Model calls 1 and 2 are the overview; the 3rd reads the first part.
      if (!sent && text.split('model call').length > 3) {
        sent = true;
        setTimeout(() => child.kill(signal), 100);
        if (twice) setTimeout(() => child.kill(signal), 400);
      }
    }, (c) => { exit = c; });
    const name = `${signal}${twice ? ' twice' : ''}`;
    const states = fs.readdirSync(path.join(dir, 'import-state'));
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'import-state', states.find((f) => f.endsWith('.json'))!), 'utf-8'));
    assert(exit === code, `${name}: exit ${code}`, `${exit} ${err}`);
    assert(after.status === 'failed' && after.errors.join().includes('--resume'), `${name}: the state says how to go on`, `${after.status} ${after.errors}`);
    assert(after.unread_chunks.length === (twice ? 2 : 1), `${name}: ${twice ? 'ends at once' : 'the part being read is finished'}`, `${after.unread_chunks}`);
    assert(!states.some((f) => f.includes('.claim.')), `${name}: no claim is left`);
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log(`# ${n - failures}/${n} passed`);
  process.exit(failures > 0 ? 1 : 0);
}

if (process.argv[2] === 'plugin') await pluginChild(process.argv[3]);
else if (process.argv[2] === 'import') await importChild(process.argv[3], process.argv[4], process.argv[5], process.argv[6]);
else await parent();
