/**
 * The lock and the state file that the readers of the session files share: only
 * one reads at a time, a damaged file never brings old chats back.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  captureLock,
  lockPathFor,
  updateMarks,
  readCaptureState,
  writeCaptureState,
  type CaptureMark,
} from '../src/capture/capture-state';

const silent = { warn: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A pid that no process has (above the largest pid of Linux and macOS). */
const NO_PID = 2 ** 22 + 1;

let home: string;
let stateFile: string;
let lockFile: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-capture-'));
  stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  lockFile = lockPathFor(stateFile);
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const age = (file: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  fs.utimesSync(file, then, then);
};
function writeLock(content: string, ageMs: number): void {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, content);
  age(lockFile, ageMs);
}
const heldBy = (pid: number) => JSON.stringify({ pid, token: 'other', since: 0 });

function chatFile(name: string, content = 'some lines\n'): string {
  const file = path.join(home, name);
  fs.writeFileSync(file, content);
  return file;
}

describe('lock', () => {
  it('is next to the state file', () => {
    expect(lockFile).toBe(path.join(home, '.totalreclaw', 'extract-state.lock'));
  });

  it('has one holder, is private, and is free again after release', () => {
    const a = captureLock(lockFile);
    const b = captureLock(lockFile);
    expect(a.take()).toBe(true);
    expect(a.take()).toBe(true);
    expect(b.take()).toBe(false);
    expect(fs.statSync(lockFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid).toBe(process.pid);
    b.release();
    expect(a.isMine()).toBe(true);
    a.release();
    expect(b.take()).toBe(true);
  });

  it('the holder renews it', () => {
    const a = captureLock(lockFile);
    a.take();
    age(lockFile, 60 * 60_000);
    a.renew();
    expect(Date.now() - fs.statSync(lockFile).mtimeMs).toBeLessThan(5_000);
  });

  it('a lock and a guard from a clock that was ahead do not stay for ever', () => {
    writeLock(heldBy(NO_PID), -60 * 60_000);
    fs.writeFileSync(`${lockFile}.take`, '{}');
    age(`${lockFile}.take`, -60 * 60_000);
    const lock = captureLock(lockFile);
    lock.take();
    expect(lock.take()).toBe(true);
  });

  it.each([
    ['a gone process, not renewed for some polls', heldBy(NO_PID), 4 * 60_000, true],
    ['a gone process, renewed a moment ago', heldBy(NO_PID), 1_000, false],
    ['a running process, not renewed for some polls', heldBy(process.pid), 4 * 60_000, false],
    ['a pid that another program uses again', heldBy(process.pid), 11 * 60_000, true],
    ['a damaged file that was just written', '{"pi', 1_000, false],
    ['an old damaged file', '', 11 * 60_000, true],
    ['an old file with the content null', 'null', 11 * 60_000, true],
  ])('%s', (_what, content, ageMs, taken) => {
    writeLock(content, ageMs);
    expect(captureLock(lockFile).take()).toBe(taken);
  });

  it('a guard file left by a crash does not keep the lock forever', () => {
    writeLock(heldBy(NO_PID), 4 * 60_000);
    fs.writeFileSync(`${lockFile}.take`, '{}');
    const lock = captureLock(lockFile);
    expect(lock.take()).toBe(false);
    age(`${lockFile}.take`, 4 * 60_000);
    lock.take();
    expect(lock.take()).toBe(true);
  });
});

describe('state file', () => {
  const read = () => readCaptureState(stateFile, silent);
  const stored = () => JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
  const write = (content: string) => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, content);
  };

  it('no file is an empty state', () => {
    expect(read()).toEqual({});
    expect(fs.existsSync(stateFile)).toBe(false);
  });

  it.each([
    ['is empty', ''],
    ['is cut off', '{"a":'],
    ['holds null', 'null'],
    ['holds a list', '[]'],
  ])('a file that %s gives no marks and is not written by the read', (_what, content) => {
    write(content);
    expect(read()).toEqual({});
    expect(fs.readFileSync(stateFile, 'utf-8')).toBe(content);
  });

  it.each([
    ['null', null],
    ['without an offset', {}],
    ['with a text as offset', { offset: '12' }],
    ['with half a byte as offset', { offset: 1.5 }],
    ['with an offset too large to count', { offset: 1e300 }],
    ['with a damaged waiting note', { offset: 0, waiting: { since: 'x' } }],
  ])('an entry that is %s is left out; the others stay', (_what, entry) => {
    write(JSON.stringify({ bad: entry, good: { offset: 0 } }));
    expect(read()).toEqual({ good: { offset: 0 } });
  });

  it('is private after a read, also when an older version made it', () => {
    write('{}');
    fs.chmodSync(stateFile, 0o644);
    read();
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
  });

  it('is written private and in one step, and says so', () => {
    expect(writeCaptureState(stateFile, { a: { offset: 1 } }, silent)).toBe(true);
    expect(stored()).toEqual({ a: { offset: 1 } });
    expect(fs.statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(stateFile))).toEqual(['extract-state.json']);
  });

  it('a write that fails says so', () => {
    fs.mkdirSync(stateFile, { recursive: true });
    expect(writeCaptureState(stateFile, {}, silent)).toBe(false);
    expect(fs.readdirSync(path.dirname(stateFile))).toEqual(['extract-state.json']);
  });

  it('is left alone when the writer lost the lock', () => {
    writeCaptureState(stateFile, { a: { offset: 2 } }, silent);
    expect(writeCaptureState(stateFile, { a: { offset: 1 } }, silent, () => false)).toBe(false);
    expect(stored()).toEqual({ a: { offset: 2 } });
    expect(fs.readdirSync(path.dirname(stateFile))).toEqual(['extract-state.json']);
  });
});

describe('marks for the chats on disk', () => {
  const line = (ts?: number) =>
    `${JSON.stringify({ type: 'session.started', ...(ts ? { ts: new Date(ts).toISOString() } : {}) })}\n`;
  const size = (file: string) => fs.statSync(file).size;

  it('position 0 only for a chat that began after the start; any other one starts at its end', () => {
    const since = Date.now() - 1000;
    const old = chatFile('old', line(since - 60_000));
    // Copied or restored into the folder now: its first line says how old it is.
    const fresh = chatFile('fresh', line(since + 500));
    const marks: Record<string, CaptureMark> = {};
    expect(updateMarks(marks, [old, fresh], since)).toBe(true);
    expect(marks).toEqual({ [old]: { offset: size(old), turnsAccum: 0 }, [fresh]: { offset: 0, turnsAccum: 0 } });
    expect(updateMarks(marks, [old, fresh], since)).toBe(false);
  });

  it('without an event time the birth of the file decides', () => {
    const chat = chatFile('plain', line());
    const marks: Record<string, CaptureMark> = {};
    updateMarks(marks, [chat], Date.now() + 60_000);
    expect(marks[chat].offset).toBe(size(chat));
  });

  it('a first line that is not complete gets no mark yet; a chat that cannot be read gets none', () => {
    const half = chatFile('half', '{"type":');
    const marks: Record<string, CaptureMark> = {};
    expect(updateMarks(marks, [half, chatFile('empty', ''), path.join(home, 'gone')], 1)).toBe(false);
    expect(marks).toEqual({});
  });

  it('a mark behind the end of its file goes to the end; another one stays', () => {
    const shrunk = chatFile('shrunk', line(Date.now()));
    const known = chatFile('known', line(Date.now()));
    const marks: Record<string, CaptureMark> = { [shrunk]: { offset: 999_999 }, [known]: { offset: 3 } };
    expect(updateMarks(marks, [shrunk, known], 1)).toBe(true);
    expect(marks).toEqual({ [shrunk]: { offset: size(shrunk), turnsAccum: 0 }, [known]: { offset: 3 } });
  });
});

describe('two real processes', () => {
  const running: ChildProcess[] = [];
  let queue: string;
  let log: string;
  let items: string[];
  beforeEach(() => {
    queue = chatFile('queue', '');
    log = path.join(home, 'done.log');
    items = [];
  });
  afterEach(() => {
    for (const child of running.splice(0)) child.kill('SIGKILL');
  });

  const add = (count: number) => {
    for (let i = 0; i < count; i++) {
      items.push(`item ${items.length}`);
      fs.appendFileSync(queue, `${items[items.length - 1]}\n`);
    }
  };
  const start = (): ChildProcess => {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'capture-process.cjs'), stateFile, queue, log], {
      stdio: 'ignore',
    });
    running.push(child);
    return child;
  };
  const done = () =>
    (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []).map((line) => {
      const [pid, item] = line.split('\t');
      return { pid: Number(pid), item };
    });
  const until = async (count: number) => {
    for (let i = 0; i < 800 && done().length < count; i++) await sleep(25);
    await sleep(400); // long enough for a second copy to appear
  };
  const holder = () => {
    const pid = JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid;
    const first = running.find((c) => c.pid === pid)!;
    return { first, other: running.find((c) => c !== first)! };
  };

  it('each item is done once, by one process', async () => {
    add(8);
    start();
    start();
    await until(8);
    add(4);
    await until(12);
    expect(done().map((d) => d.item)).toEqual(items);
    expect(new Set(done().map((d) => d.pid)).size).toBe(1);
  }, 60_000);

  it('a killed holder is replaced, and what is done stays done', async () => {
    add(3);
    start();
    start();
    await until(3);
    const { first, other } = holder();
    first.kill('SIGKILL');
    add(3);
    await until(6);
    expect(done().map((d) => d.item)).toEqual(items);
    expect(done().slice(3).every((d) => d.pid === other.pid)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid).toBe(other.pid);
  }, 60_000);

  it('a holder that was stopped and wakes up does not write its old state', async () => {
    add(20);
    start();
    start();
    for (let i = 0; i < 400 && done().length < 1; i++) await sleep(10);
    await sleep(150); // into the next model call
    const { first, other } = holder();
    first.kill('SIGSTOP'); // in the middle of a model call
    await until(20);
    first.kill('SIGCONT');
    await sleep(600);
    expect(done().map((d) => d.item)).toEqual(items);
    expect(done().filter((d) => d.pid === other.pid).length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[queue]).toEqual({ offset: 20 });
  }, 60_000);
});
