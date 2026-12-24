// scanner-sim: allow — test only, not shipped. Another process releases the lock.
/**
 * `groups-marks.json` is changed by the plugin and by the MCP reader: each
 * change holds the lock, so none is lost.
 *
 * Run with: npx tsx chat-groups/marks-lock.test.ts
 */

import { fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MARKS_FILE, addMark, clearMark, readClosed, readMarks, replaceBrokenMarks, setClosed, startMarks, startReaderMarks } from './files.js';

const throws = (work: () => unknown): boolean => {
  try {
    work();
    return false;
  } catch {
    return true;
  }
};

// As one of the two writers: wait for the start, then add marks.
const [, , writer, writerDir] = process.argv;
if (writer) {
  await new Promise((go) => { process.once('message', go); process.send!('up'); });
  for (let i = 0; i < 100; i++) {
    // On a slow computer one writer can keep the lock from the other for over a second.
    // Then the change is refused, and nothing is written: try it again.
    while (throws(() => addMark(writerDir, `${writer}-${i}`, 'g'))) await new Promise((go) => setTimeout(go, 5));
    await new Promise((go) => setTimeout(go, Math.random() * 4));
  }
  process.exit(0);
}

let passed = 0;
let failed = 0;
function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) passed++;
  else failed++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-marks-lock-'));
const lock = path.join(dir, `${MARKS_FILE}.lock`);
addMark(dir, 'a', 'g1');

// Another program holds the lock.
fs.writeFileSync(lock, '');
assert(throws(() => addMark(dir, 'b', 'g2')), 'addMark does not write past a lock');
assert(throws(() => setClosed(dir, 'a', [[0, 1]])), 'nor setClosed');
assert(throws(() => clearMark(dir, 'a')), 'nor clearMark');
assert(throws(() => startMarks(dir)) && throws(() => startReaderMarks(dir)), 'nor the first starts');
assert(Object.keys(readMarks(dir)).join() === 'a' && readClosed(dir, 'a').ranges.length === 0, 'the file is as it was');

// Nothing to write: no lock is asked for (a read-only folder, a lock left by a kill).
fs.rmSync(lock);
startMarks(dir);
fs.writeFileSync(lock, '');
assert(!throws(() => [startMarks(dir), startReaderMarks(dir), replaceBrokenMarks(dir)]), 'the starts and the repair read only, when done');
assert(!throws(() => [addMark(dir, 'a', 'g1'), clearMark(dir, 'none')]), 'so do a mark that is there and a reset without one');

// It lets go a moment later: the change waits for it.
const other = spawn(process.execPath, ['-e', `console.log('up'); setTimeout(() => require('fs').rmSync(${JSON.stringify(lock)}), 200)`]);
await new Promise((ok) => other.stdout.once('data', ok));
assert(!throws(() => addMark(dir, 'b', 'g2')), 'a lock that is held shortly is waited for');
assert(Object.keys(readMarks(dir)).sort().join() === 'a,b' && !fs.existsSync(lock), 'both marks are there, and no lock is left');

// Two programs that write at once lose nothing.
const both = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-marks-two-'));
const writers = ['x', 'y'].map((name) => fork(process.argv[1], [name, both], { execArgv: process.execArgv }));
await Promise.all(writers.map((w) => new Promise((ok) => w.once('message', ok))));
const codes = Promise.all(writers.map((w) => new Promise((ok) => w.once('exit', ok))));
writers.forEach((w) => w.send('go'));
assert((await codes).join() === '0,0' && Object.keys(readMarks(both)).length === 200, 'two writers at once: all 200 marks are there');

fs.rmSync(both, { recursive: true, force: true });
fs.rmSync(dir, { recursive: true, force: true });
console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
