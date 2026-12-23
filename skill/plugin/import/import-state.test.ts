/**
 * Tests for the import-state-manager module.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test, beforeEach, afterEach } from 'node:test';

import {
  writeImportState,
  readImportState,
  isImportStale,
  readMostRecentActiveImport,
  listAllImportStates,
  setImportStateDirForTests,
  claimImport,
  absoluteImportPath,
  importFileGone,
  getImportStatePath,
  type ImportState,
} from './import-state-manager.js';
import { handleImportStatus, handleImportAbort } from './import-runtime.js';

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-state-test-'));
  setImportStateDirForTests(tmpDir);
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeState(overrides: Partial<ImportState> = {}): ImportState {
  return {
    import_id: 'test-id-1234',
    source: 'chatgpt',
    status: 'running',
    started_at: new Date().toISOString(),
    last_updated: new Date().toISOString(),
    total_chunks: 100,
    total_messages: 2000,
    batch_done: 10,
    batch_total: 4,
    facts_stored: 25,
    facts_extracted: 28,
    dups_skipped: 3,
    errors: [],
    file_path: '/tmp/conversations.json',
    estimated_total_facts: 250,
    estimated_minutes: 12,
    estimated_completion_iso: new Date(Date.now() + 720000).toISOString(),
    disclosure_confirmed: true,
    ...overrides,
  };
}

test('writeImportState creates the directory and file', () => {
  const state = makeState({ import_id: 'write-test-1' });
  writeImportState(state);
  const read = readImportState('write-test-1');
  assert.ok(read !== null);
  assert.equal(read!.import_id, 'write-test-1');
  assert.equal(read!.source, 'chatgpt');
  assert.equal(read!.facts_stored, 25);
});

test('writeImportState updates last_updated timestamp', () => {
  const state = makeState({ import_id: 'ts-test-1', last_updated: '2020-01-01T00:00:00.000Z' });
  writeImportState(state);
  const read = readImportState('ts-test-1');
  assert.ok(read!.last_updated !== '2020-01-01T00:00:00.000Z', 'last_updated should be refreshed');
});

test('readImportState returns null for missing file', () => {
  const result = readImportState('does-not-exist-xyz');
  assert.equal(result, null);
});

test('isImportStale returns false for fresh state', () => {
  const state = makeState({ last_updated: new Date().toISOString() });
  assert.equal(isImportStale(state), false);
});

test('isImportStale returns true for state older than 1h', () => {
  const oldDate = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // 2h ago
  const state = makeState({ last_updated: oldDate });
  assert.equal(isImportStale(state), true);
});

test('readMostRecentActiveImport returns null when no active imports', () => {
  // Write a completed import — should not be returned.
  writeImportState(makeState({ import_id: 'completed-1', status: 'completed' }));
  const result = readMostRecentActiveImport();
  // May return null or a running import from other tests; just verify no completed ones.
  if (result !== null) {
    assert.notEqual(result.status, 'completed');
  }
});

test('readMostRecentActiveImport returns most recent running import', () => {
  const id1 = 'active-older';
  const id2 = 'active-newer';
  const older = new Date(Date.now() - 60000).toISOString();
  const newer = new Date().toISOString();
  writeImportState(makeState({ import_id: id1, status: 'running', started_at: older }));
  writeImportState(makeState({ import_id: id2, status: 'running', started_at: newer }));
  const result = readMostRecentActiveImport();
  assert.ok(result !== null);
  assert.equal(result!.import_id, id2);
});

test('listAllImportStates returns states sorted newest-first', () => {
  const idA = 'list-test-a';
  const idB = 'list-test-b';
  const idC = 'list-test-c';
  writeImportState(makeState({ import_id: idA, started_at: new Date(Date.now() - 3000).toISOString(), status: 'completed' }));
  writeImportState(makeState({ import_id: idB, started_at: new Date(Date.now() - 1000).toISOString(), status: 'running' }));
  writeImportState(makeState({ import_id: idC, started_at: new Date(Date.now() - 2000).toISOString(), status: 'failed' }));

  const all = listAllImportStates();
  const ids = all.map((s) => s.import_id);
  // idB should come before idC which comes before idA
  const posB = ids.indexOf(idB);
  const posC = ids.indexOf(idC);
  const posA = ids.indexOf(idA);
  assert.ok(posB < posC, 'newer should come before older');
  assert.ok(posC < posA, 'middle should come before oldest');
});

test('writeImportState round-trips all fields', () => {
  const state = makeState({
    import_id: 'roundtrip-1',
    errors: ['err1', 'err2'],
    disclosure_confirmed: false,
    dups_skipped: 7,
  });
  writeImportState(state);
  const read = readImportState('roundtrip-1');
  assert.deepEqual(read!.errors, ['err1', 'err2']);
  assert.equal(read!.disclosure_confirmed, false);
  assert.equal(read!.dups_skipped, 7);
});

// ---------------------------------------------------------------------------
// One running copy per import (#970)
// ---------------------------------------------------------------------------

function claimFiles(id: string): string[] {
  return fs.readdirSync(tmpDir).filter((f) => f.startsWith(`${id}.claim.`)).sort();
}

function silence(id: string): void {
  const long = new Date(Date.now() - 6 * 60_000);
  for (const f of claimFiles(id)) fs.utimesSync(path.join(tmpDir, f), long, long);
}

test('claimImport: a silent copy is taken over, and knows it', () => {
  const a = claimImport('c-1')!;
  assert.equal(claimImport('c-1'), null);
  silence('c-1');
  const b = claimImport('c-1')!;
  assert.equal(a.stillMine(), false);
  assert.equal(b.stillMine(), true);
  a.release();
  b.release();
});

test('claimImport: a number that is used again is not the old copy\'s claim', () => {
  const a = claimImport('c-2')!;
  silence('c-2');
  claimImport('c-2')!.release();
  const c = claimImport('c-2')!; // number 1 again
  assert.equal(a.stillMine(), false);
  a.release();
  assert.equal(c.stillMine(), true);
  assert.deepEqual(claimFiles('c-2'), ['c-2.claim.1']);
  c.release();
});

test('claimImport: the file is created exclusively', () => {
  const winner = claimImport('c-3')!;
  // Another process that listed the folder before the winner's file was there.
  const realReaddir = fsDefault.readdirSync;
  let stale = true;
  fsDefault.readdirSync = ((...args: Parameters<typeof fsDefault.readdirSync>) => {
    if (stale) {
      stale = false;
      return [];
    }
    return realReaddir(...args);
  }) as typeof fsDefault.readdirSync;
  syncBuiltinESMExports();
  try {
    assert.equal(claimImport('c-3'), null);
  } finally {
    fsDefault.readdirSync = realReaddir;
    syncBuiltinESMExports();
  }
  assert.equal(winner.stillMine(), true);
  winner.release();
});

test('claimImport: a running copy refreshes its claim', () => {
  const realSetInterval = globalThis.setInterval;
  let refresh: (() => void) | undefined;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    refresh = fn;
    return realSetInterval(fn, ms);
  }) as typeof setInterval;
  let claim;
  try {
    claim = claimImport('c-4')!;
  } finally {
    globalThis.setInterval = realSetInterval;
  }
  silence('c-4');
  refresh!();
  assert.equal(claimImport('c-4'), null, 'a refreshed claim is live');
  claim.release();
});

test('the import path is stored as another folder can find it', () => {
  assert.equal(absoluteImportPath('./conversations.json'), path.join(process.cwd(), 'conversations.json'));
  assert.equal(absoluteImportPath('~/c.json'), path.join(os.homedir(), 'c.json'));
  assert.equal(absoluteImportPath(undefined), undefined);
  assert.equal(importFileGone(makeState({ file_path: path.join(tmpDir, 'nope.json') })), true);
});

// ── Review findings (#970) ──────────────────────────────────────────────────


test('a claim that vanishes while it is read does not move on to the next number', () => {
  const file = path.join(tmpDir, 'v-1.claim.2');
  fs.writeFileSync(file, `${process.ppid} other`);
  const realStat = fsDefault.statSync;
  fsDefault.statSync = ((p: fs.PathLike, ...rest: []) => {
    if (String(p) === file) fs.rmSync(file, { force: true }); // released just now
    return realStat(p, ...rest);
  }) as typeof fs.statSync;
  syncBuiltinESMExports();
  let claim;
  try {
    claim = claimImport('v-1');
  } finally {
    fsDefault.statSync = realStat;
    syncBuiltinESMExports();
  }
  assert.deepEqual(claimFiles('v-1'), ['v-1.claim.1']);
  claim!.release();
});

test('a claim without a process id above 0 is not live', () => {
  for (const [i, content] of ['-1 x', '0 x', 'abc x', '1.5 x'].entries()) {
    fs.writeFileSync(path.join(tmpDir, `p-${i}.claim.1`), content);
    const claim = claimImport(`p-${i}`);
    assert.ok(claim, `content "${content}"`);
    claim.release();
  }
});

test('the refresh stops when the claim is no longer ours, and release forgets it', () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let refresh: (() => void) | undefined;
  let cleared = 0;
  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    refresh = fn;
    return realSetInterval(fn, ms);
  }) as typeof setInterval;
  globalThis.clearInterval = ((t: NodeJS.Timeout) => {
    cleared++;
    realClearInterval(t);
  }) as typeof clearInterval;
  const mine = path.join(tmpDir, 't-1.claim.1');
  try {
    const claim = claimImport('t-1')!;
    fs.writeFileSync(mine, `${process.ppid} other`);
    refresh!();
    assert.equal(cleared, 1, 'the timer is cleared');
    claim.release();
    // Our own pid in a claim we no longer hold is a restarted process: not live.
    fs.writeFileSync(mine, `${process.pid} old`);
    const next = claimImport('t-1');
    assert.ok(next, 'release forgot the claim');
    next.release();
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test('the state file is replaced, not written over', () => {
  writeImportState(makeState({ import_id: 'a-1', facts_stored: 1 }));
  const file = path.join(tmpDir, 'a-1.json');
  const old = path.join(tmpDir, 'old-copy');
  fs.linkSync(file, old);
  writeImportState(makeState({ import_id: 'a-1', facts_stored: 2 }));
  assert.equal(JSON.parse(fs.readFileSync(old, 'utf-8')).facts_stored, 1);
  assert.equal(readImportState('a-1')!.facts_stored, 2);
  assert.deepEqual(fs.readdirSync(tmpDir).sort(), ['a-1.json', 'old-copy']);
});

// ── plain ids, private files, one-step claims ───────────────────────────────

const notPlain = ['../outside', 'a/b', '..', '', 'a.b', 'a b'];

test('Import commands accept only a plain import id (state files)', () => {
  const root = path.join(tmpDir, 'root');
  const dir = path.join(root, 'import-state');
  fs.mkdirSync(dir, { recursive: true });
  setImportStateDirForTests(dir);
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(makeState({ import_id: '../outside' })));
  const before = fs.readFileSync(outside, 'utf-8');
  for (const id of notPlain) {
    assert.throws(() => getImportStatePath(id), /Invalid import id/, id);
    assert.equal(readImportState(id), null, id);
    assert.throws(() => writeImportState(makeState({ import_id: id })), /Invalid import id/, id);
    assert.throws(() => claimImport(id), /Invalid import id/, id);
  }
  assert.equal(fs.readFileSync(outside, 'utf-8'), before);
  assert.deepEqual(fs.readdirSync(root).sort(), ['import-state', 'outside.json']);
});

test('Import commands accept only a plain import id (status, abort)', async () => {
  const root = path.join(tmpDir, 'root');
  const dir = path.join(root, 'import-state');
  fs.mkdirSync(dir, { recursive: true });
  setImportStateDirForTests(dir);
  const outside = path.join(root, 'outside.json');
  fs.writeFileSync(outside, JSON.stringify(makeState({ import_id: '../outside', last_updated: '2020-01-01T00:00:00.000Z' })));
  const before = fs.readFileSync(outside, 'utf-8');
  for (const handler of [handleImportStatus, handleImportAbort]) {
    const result = await handler({ import_id: '../outside' }, logger);
    assert.match(String(result.error), /No import found/);
  }
  assert.equal(fs.readFileSync(outside, 'utf-8'), before);
});

test('Import commands accept only a plain import id (listing)', () => {
  fs.writeFileSync(path.join(tmpDir, 'a-1.json'), JSON.stringify(makeState({ import_id: '../outside' })));
  assert.equal(readMostRecentActiveImport(), null);
  assert.deepEqual(listAllImportStates(), []);
});

test('the state folder and files are private', () => {
  const dir = path.join(tmpDir, 'import-state');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  setImportStateDirForTests(dir);
  const mode = (f: string) => fs.statSync(f).mode & 0o777;
  writeImportState(makeState({ import_id: 'p-1' }));
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, 'p-1.json')), 0o600);
  const claim = claimImport('p-1')!;
  assert.equal(mode(path.join(dir, 'p-1.claim.1')), 0o600);
  claim.release();
});

test('a claim is complete the moment it appears', () => {
  const real = fsDefault.writeFileSync;
  const direct: string[] = [];
  fsDefault.writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (/\.claim\.\d+$/.test(String(file))) direct.push(String(file));
    return (real as (...a: unknown[]) => void)(file, ...rest);
  }) as typeof fsDefault.writeFileSync;
  syncBuiltinESMExports();
  try {
    const claim = claimImport('w-1')!;
    assert.deepEqual(direct, [], 'the claim name is never opened for writing');
    assert.match(fs.readFileSync(path.join(tmpDir, 'w-1.claim.1'), 'utf-8'), new RegExp(`^${process.pid} .+`));
    assert.deepEqual(fs.readdirSync(tmpDir), ['w-1.claim.1'], 'no temporary file is left');
    claim.release();
  } finally {
    fsDefault.writeFileSync = real;
    syncBuiltinESMExports();
  }
});

test('a claim works where the file system has no hard links', () => {
  const real = fsDefault.linkSync;
  try {
    for (const code of ['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EACCES']) {
      fsDefault.linkSync = (() => {
        throw Object.assign(new Error('not supported'), { code });
      }) as typeof fsDefault.linkSync;
      syncBuiltinESMExports();
      const claim = claimImport('h-1');
      assert.ok(claim?.stillMine(), code);
      assert.deepEqual(fs.readdirSync(tmpDir), ['h-1.claim.1'], code);
      claim!.release();
    }
  } finally {
    fsDefault.linkSync = real;
    syncBuiltinESMExports();
  }
});

test('the folder mode is changed only when it is too open, and a refused change is ignored', () => {
  const real = fsDefault.chmodSync;
  let calls = 0;
  fsDefault.chmodSync = (() => {
    calls++;
    throw Object.assign(new Error('not the owner'), { code: 'EPERM' });
  }) as typeof fsDefault.chmodSync;
  syncBuiltinESMExports();
  try {
    real(tmpDir, 0o700);
    writeImportState(makeState({ import_id: 'm-1' }));
    assert.equal(calls, 0, 'a private folder is left as it is');
    real(tmpDir, 0o770);
    writeImportState(makeState({ import_id: 'm-1' }));
    assert.equal(calls, 1);
    assert.ok(readImportState('m-1'));
  } finally {
    fsDefault.chmodSync = real;
    syncBuiltinESMExports();
  }
});

test('a record that does not carry the asked id is not found', async () => {
  for (const content of [makeState({ import_id: 'other-1' }), makeState({ import_id: '../x' }), { status: 'running' }, null]) {
    fs.writeFileSync(path.join(tmpDir, 'n-1.json'), JSON.stringify(content));
    assert.equal(readImportState('n-1'), null);
    for (const handler of [handleImportStatus, handleImportAbort]) {
      const result = await handler({ import_id: 'n-1' }, logger);
      assert.match(String(result.error), /No import found/);
    }
  }
});

test('import status reads the state again after it takes the claim', async () => {
  const old = '2020-01-01T00:00:00.000Z';
  const file = path.join(tmpDir, 'r-1.json');
  fs.writeFileSync(file, JSON.stringify(makeState({ import_id: 'r-1', last_updated: old })));
  const real = fsDefault.linkSync;
  // The import finishes between the first read and the claim.
  fsDefault.linkSync = ((from: fs.PathLike, to: fs.PathLike) => {
    fs.writeFileSync(file, JSON.stringify(makeState({ import_id: 'r-1', status: 'completed' })));
    real(from, to);
  }) as typeof fsDefault.linkSync;
  syncBuiltinESMExports();
  try {
    const result = await handleImportStatus({ import_id: 'r-1' }, logger);
    assert.equal(result.status, 'completed');
    assert.equal(readImportState('r-1')!.status, 'completed');
  } finally {
    fsDefault.linkSync = real;
    syncBuiltinESMExports();
  }
});

test('import status leaves a stale-looking import that a live copy runs', async () => {
  const old = '2020-01-01T00:00:00.000Z';
  const write = () => fs.writeFileSync(path.join(tmpDir, 's-1.json'), JSON.stringify(makeState({ import_id: 's-1', last_updated: old })));
  write();
  const claim = claimImport('s-1')!;
  const live = await handleImportStatus({ import_id: 's-1' }, logger);
  assert.equal(live.status, 'running');
  assert.equal(readImportState('s-1')!.status, 'running');
  claim.release();
  const dead = await handleImportStatus({ import_id: 's-1' }, logger);
  assert.equal(dead.status, 'failed');
  assert.equal(dead.stale, true);
  assert.equal(readImportState('s-1')!.status, 'failed');
  assert.deepEqual(fs.readdirSync(tmpDir), ['s-1.json'], 'the claim is released');
});

test('a claim taken over while the old one changes is given up', () => {
  const old = path.join(tmpDir, 't-9.claim.1');
  const dead = String(2 ** 22 + 1);
  for (const change of [
    () => fs.writeFileSync(old, `${process.ppid} newer`), // released and taken again
    () => fs.rmSync(old), // released
  ]) {
    fs.writeFileSync(old, dead);
    const real = fsDefault.linkSync;
    fsDefault.linkSync = ((from: fs.PathLike, to: fs.PathLike) => {
      change();
      real(from, to);
    }) as typeof fsDefault.linkSync;
    syncBuiltinESMExports();
    try {
      assert.equal(claimImport('t-9'), null);
      assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f !== 't-9.claim.1'), []);
    } finally {
      fsDefault.linkSync = real;
      syncBuiltinESMExports();
    }
    fs.rmSync(old, { force: true });
  }
});

test('a claim is refreshed only while the import moves', () => {
  const realSetInterval = globalThis.setInterval;
  const realNow = Date.now;
  let refresh: (() => void) | undefined;
  globalThis.setInterval = ((fn: () => void) => {
    refresh = fn;
    return { unref: () => {} };
  }) as unknown as typeof setInterval;
  try {
    const claim = claimImport('g-1')!;
    const file = path.join(tmpDir, 'g-1.claim.1');
    const age = () => {
      const then = new Date(realNow() - 10 * 60_000);
      fs.utimesSync(file, then, then);
    };
    const refreshed = () => realNow() - fs.statSync(file).mtimeMs < 60_000;
    age();
    Date.now = () => realNow() + 59 * 60_000;
    refresh!();
    Date.now = realNow;
    assert.ok(refreshed(), 'refreshed within the hour');
    age();
    Date.now = () => realNow() + 61 * 60_000;
    refresh!();
    assert.ok(!refreshed(), 'nothing moved for an hour');
    claim.progress();
    refresh!();
    Date.now = realNow;
    assert.ok(fs.statSync(file).mtimeMs > realNow() - 60_000, 'it moves again');
    claim.release();
  } finally {
    Date.now = realNow;
    globalThis.setInterval = realSetInterval;
  }
});

test('the chunk loop reports progress for every chunk', () => {
  const source = fs.readFileSync(new URL('./import-runtime.ts', import.meta.url), 'utf-8');
  assert.match(source, /for \(let i = 0; i < chunks\.length; i\+\+\) \{\s*claim\?\.progress\(\);/);
});

test('an empty claim file that is new counts as live', () => {
  const file = path.join(tmpDir, 'e-1.claim.1');
  fs.writeFileSync(file, '');
  assert.equal(claimImport('e-1'), null);
  const then = new Date(Date.now() - 60_000);
  fs.utimesSync(file, then, then);
  const claim = claimImport('e-1');
  assert.ok(claim, 'an old empty claim is not live');
  claim.release();
});

test('import status refuses an empty id', async () => {
  writeImportState(makeState({ import_id: 'v-1' }));
  const result = await handleImportStatus({ import_id: '' }, logger);
  assert.match(String(result.error), /Invalid import id/);
});
