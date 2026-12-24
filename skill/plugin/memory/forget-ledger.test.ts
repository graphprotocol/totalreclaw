/**
 * The saved forgotten list, with the real core's sealed format (#934).
 * Run with: npx tsx memory/forget-ledger.test.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedForgottenList } from '../forget/ledger.js';
import { deriveKeys } from '../crypto/crypto.js';

const core = createRequire(import.meta.url)('@totalreclaw/core');
const EOA = `0x${'Ab'.repeat(20)}`;
const KEY = Buffer.alloc(32, 7);
const dir = () => mkdtempSync(join(tmpdir(), 'ledger-'));
const open = (d: string) => new SharedForgottenList(d, EOA, KEY, () => core);
const file = (d: string) => join(d, `forget-ledger-${EOA.toLowerCase()}.sealed`);
const lock = (d: string) => `${file(d)}.node-lock`;

const tests: Array<[string, () => void]> = [
  ['is sealed, shared and in the Hermes format', () => {
    const d = dir();
    assert.equal(open(d).add({ id: 'a', text: 'User likes scuba', embedding: [0.5] }), true);
    assert.ok(!readFileSync(file(d)).toString('latin1').includes('scuba'));
    const doc = JSON.parse(Buffer.from(core.openLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), readFileSync(file(d)))).toString());
    assert.equal(doc.v, 1);
    assert.deepEqual(Object.keys(doc.entries[0]).sort(), ['at', 'embedding', 'id', 'text']);
    assert.equal(statSync(file(d)).mode & 0o777, 0o600);
    assert.equal(open(d).get('a')?.text, 'User likes scuba');
  }],
  ['sees what another process wrote, and removes', () => {
    const d = dir();
    const one = open(d);
    const two = open(d);
    one.add({ id: 'a', text: 'x' });
    two.add({ id: 'b', text: 'y' });
    assert.deepEqual(one.entries().map((e) => e.id).sort(), ['a', 'b']);
    one.remove('b');
    assert.deepEqual(two.entries().map((e) => e.id), ['a']);
  }],
  ['a busy lock keeps the change in memory and saves it later', () => {
    const d = dir();
    const list = open(d);
    writeFileSync(lock(d), '');
    list.add({ id: 'a', text: 'x' });
    assert.equal(list.unsaved, true);
    assert.equal(list.get('a')?.text, 'x');
    unlinkSync(lock(d));
    assert.equal(list.flush(), true);
    assert.equal(open(d).get('a')?.text, 'x');
  }],
  ['a save by Hermes between the read and the rename is merged, not lost', () => {
    const d = dir();
    const list = open(d);
    const real = (list as any).core();
    let outside = 0;
    (list as any).core = () => ({
      ...real,
      openLocalFile: real.openLocalFile,
      localFileVersion: real.localFileVersion,
      sealLocalFile: (...args: Parameters<typeof real.sealLocalFile>) => {
        // Another writer, which does not take this lock, saves now.
        if (outside++ === 0) {
          const doc = { v: 1, entries: [{ id: 'hermes', text: 'y', at: 1 }] };
          writeFileSync(file(d), real.sealLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), Buffer.from(JSON.stringify(doc))));
        }
        return real.sealLocalFile(...args);
      },
    });
    list.add({ id: 'a', text: 'x' });
    assert.deepEqual(open(d).entries().map((e) => e.id).sort(), ['a', 'hermes']);
    assert.equal(list.unsaved, false);
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
  }],
  ['keys that Hermes adds are kept', () => {
    const d = dir();
    const doc = { v: 1, imported: 'abc', other: { n: 1 }, entries: [{ id: 'h', text: 'y', at: 1, more: true, embedding: [1] }] };
    writeFileSync(file(d), core.sealLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), Buffer.from(JSON.stringify(doc))));
    const list = open(d);
    list.add({ id: 'a', text: 'x' });
    list.remove('a');
    const saved = JSON.parse(Buffer.from(core.openLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), readFileSync(file(d)))).toString());
    assert.deepEqual(saved, doc);
  }],
  ['one bad entry or vector does not turn the check off', () => {
    const d = dir();
    const doc = { v: 1, entries: [{ id: 'n', text: null, at: 1 }, { id: 'h', text: 'y', at: 1, embedding: [null] }] };
    writeFileSync(file(d), core.sealLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), Buffer.from(JSON.stringify(doc))));
    const list = open(d);
    list.add({ id: 'a', text: 'x', embedding: [Number.NaN] });
    assert.deepEqual(list.entries().map((e) => [e.id, e.embedding]), [['h', undefined], ['a', undefined]]);
  }],
  ['a file that does not open is read again before it is set aside', () => {
    const d = dir();
    open(d).add({ id: 'a', text: 'x' });
    const real = core.openLocalFile;
    let calls = 0;
    core.openLocalFile = (...args: unknown[]) => { if (++calls === 1) throw new Error('half written'); return real(...args); };
    try {
      assert.deepEqual(open(d).entries().map((e) => e.id), ['a']);
    } finally {
      core.openLocalFile = real;
    }
    assert.ok(!readdirSync(d).some((n) => n.includes('.unreadable-')));
  }],
  ['a file of a newer version is left in place, without a second read', () => {
    const d = dir();
    open(d).add({ id: 'a', text: 'x' });
    const { openLocalFile, localFileVersion } = core;
    let calls = 0;
    core.openLocalFile = () => { calls++; throw new Error('newer'); };
    core.localFileVersion = () => 2;
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => warned.push(m);
    try {
      const l = open(d);
      assert.equal(l.entries().length, 0);
      assert.equal(calls, 1);
      assert.equal(l.unreadable, true);
      l.entries();
      assert.equal(calls, 1, 'not read again within a few seconds');
    } finally {
      console.warn = warn;
      Object.assign(core, { openLocalFile, localFileVersion });
    }
    assert.match(warned.join(), /newer version/);
    assert.doesNotMatch(warned.join(), /set aside/);
  }],
  ['a list that cannot be read at all is said once', () => {
    const d = dir();
    mkdirSync(file(d));
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => warned.push(m);
    try {
      const l = open(d);
      l.entries();
      l.entries();
      assert.equal(l.unreadable, true);
    } finally {
      console.warn = warn;
    }
    assert.equal(warned.length, 1);
  }],
  ['reads a list that the Python client wrote', () => {
    const fixtures = new URL('../../../tests/parity/fixtures/', import.meta.url);
    const phrase = 'abandon '.repeat(11) + 'about'; // the public test phrase
    const { encryptionKey } = deriveKeys(phrase);
    const address = core.deriveEoa(phrase).address.toLowerCase();
    const d = dir();
    writeFileSync(join(d, `forget-ledger-${address}.sealed`), readFileSync(new URL('forget-ledger-python.sealed', fixtures)));
    const l = new SharedForgottenList(d, address, encryptionKey, () => core);
    assert.deepEqual(l.entries().map((e) => [e.id, e.text, e.embedding]), [
      ['py-0', 'User wants to get a scuba diving certification', [0.25, -0.5, 1]],
      ['py-1', 'O utilizador vive em Lisb\u00f4a \u{1F40B}', undefined],
    ]);
    assert.equal(l.unreadable, false);
  }],
  ['an old list of an earlier Hermes is named once', () => {
    const d = dir();
    writeFileSync(join(d, `forgotten-${EOA.toLowerCase()}.enc`), 'old');
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (m: string) => warned.push(m);
    try {
      const l = open(d);
      l.entries();
      l.entries();
    } finally {
      console.warn = warn;
    }
    assert.equal(warned.length, 1);
    assert.match(warned[0], /forgotten-0x(ab){20}\.enc/);
  }],
  ['an unsaved change counts as a change', () => {
    const d = dir();
    const list = open(d);
    writeFileSync(lock(d), '');
    const before = Date.now();
    list.add({ id: 'a', text: 'x' });
    assert.ok(list.changedAt >= before);
  }],
  ['a lock left behind is taken over', () => {
    const d = dir();
    writeFileSync(lock(d), '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock(d), old, old);
    const list = open(d);
    list.add({ id: 'a', text: 'x' });
    assert.equal(list.unsaved, false);
  }],
  ['a damaged file is set aside, never written over, and stays reported', () => {
    const d = dir();
    writeFileSync(file(d), 'garbage');
    const list = open(d);
    assert.deepEqual(list.entries(), []);
    assert.equal(list.unreadable, true);
    const aside = readdirSync(d).find((n) => n.includes('.unreadable-'))!;
    assert.equal(readFileSync(join(d, aside), 'utf8'), 'garbage');
    assert.equal(open(d).unreadable, true);
  }],
  ['past 500 entries the oldest leave the list, and they are counted', () => {
    const d = dir();
    const list = open(d);
    for (let i = 0; i < 502; i++) list.add({ id: `i${i}`, text: `t${i}`, embedding: [1] });
    const all = open(d).entries();
    assert.equal(all.length, 500);
    assert.equal(all[0].id, 'i2');
    assert.ok(all.every((e) => e.embedding));
    assert.equal(list.dropped, 2);
  }],
  ['half a character is taken out, on add and on read', () => {
    const d = dir();
    const doc = { v: 1, entries: [{ id: 'f', text: 'from the file \ud83d', at: 1, more: 'kept' }] };
    writeFileSync(file(d), core.sealLocalFile(KEY.toString('hex'), 'forget-ledger', EOA.toLowerCase(), Buffer.from(JSON.stringify(doc))));
    const list = open(d);
    list.add({ id: 'a', text: 'added \udc00' });
    assert.deepEqual(list.entries().map((e) => e.text), ['from the file ', 'added ']);
    assert.equal((list.entries()[0] as { more?: string }).more, 'kept');
  }],
];

let failed = 0;
for (const [name, run] of tests) {
  try {
    run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}
process.exit(failed ? 1 : 0);
