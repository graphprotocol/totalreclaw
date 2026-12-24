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
  hookMarker,
  hookSays,
  hookWantsAll,
  lockPathFor,
  HOOK_FRESH_MS,
  rememberPlaces,
  updateMarks,
  readCaptureState,
  writeCaptureState,
  takeNewerMarks,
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

  it('tells when the holder that it replaced had renewed, once', () => {
    writeLock(heldBy(NO_PID), 4 * 60_000);
    const renewed = fs.statSync(lockFile).mtimeMs;
    const lock = captureLock(lockFile);
    lock.take();
    expect(lock.replaced()).toBeCloseTo(renewed, -1);
    lock.take();
    expect(lock.replaced()).toBeUndefined();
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

describe('a disk that is full', () => {
  it('leaves no empty lock behind', () => {
    const real = fs.writeFileSync;
    const full = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...rest) => {
      real(file, '', { flag: 'wx' });
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    });
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      expect(() => captureLock(lockFile).take()).toThrow('full');
    } finally {
      full.mockRestore();
    }
    expect(fs.existsSync(lockFile)).toBe(false);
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
  ])('a file that %s waits one try, then gives no marks, and is never written by the read', (_what, content) => {
    write(content);
    expect(read()).toBeUndefined();
    expect(read()).toEqual({});
    expect(fs.readFileSync(stateFile, 'utf-8')).toBe(content);
  });

  it('a damaged file is kept as a copy', () => {
    write('{"a":');
    read();
    read();
    expect(fs.readFileSync(`${stateFile}.damaged`, 'utf-8')).toBe('{"a":');
    expect(fs.statSync(`${stateFile}.damaged`).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['null', 'null'],
    ['a list', '[]'],
  ])('a file that holds %s gives no marks', (_what, content) => {
    write(content);
    expect(read()).toEqual({});
  });

  it('a file that is complete at the next try is read', () => {
    write('{"a":');
    expect(read()).toBeUndefined();
    write('{"a":{"offset":3}}');
    expect(read()).toEqual({ a: { offset: 3 } });
    write('{');
    expect(read()).toBeUndefined(); // counted from new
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

  it('a chmod that fails is only a warning', () => {
    write('{"a":{"offset":3}}');
    fs.chmodSync(stateFile, 0o644);
    const warnings: string[] = [];
    const spy = jest.spyOn(require('node:fs') as typeof fs, 'chmodSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });
    try {
      expect(readCaptureState(stateFile, { warn: (m) => warnings.push(m) })).toEqual({ a: { offset: 3 } });
    } finally {
      spy.mockRestore();
    }
    expect(warnings).toEqual([expect.stringContaining('private')]);
  });

  const notRoot = process.getuid?.() === 0 ? it.skip : it;
  notRoot('a folder that cannot be written: the save says so and the lock is not taken', () => {
    write('{"a":{"offset":3}}');
    const dir = path.dirname(stateFile);
    fs.chmodSync(dir, 0o500);
    try {
      expect(writeCaptureState(stateFile, { a: { offset: 4 } }, silent)).toBe(false);
      expect(() => captureLock(lockFile).take()).toThrow();
      expect(read()).toEqual({ a: { offset: 3 } });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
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
    expect(marks).toEqual({ [old]: { offset: size(old), turnsAccum: 0, seq: since - 60_000, line: expect.any(String) }, [fresh]: { offset: 0, turnsAccum: 0 } });
    expect(updateMarks(marks, [old, fresh], since)).toBe(false);
  });

  it.each([
    ['without an event time', line()],
    ['that is damaged', 'not json\n'],
  ])('a chat with a first line %s starts at its end', (_what, content) => {
    const chat = chatFile('plain', content);
    const marks: Record<string, CaptureMark> = {};
    updateMarks(marks, [chat], 1);
    expect(marks[chat].offset).toBe(size(chat));
  });

  // OpenClaw up to 2026.7 writes a full file again without its oldest lines.
  describe('a file that was cut at the front', () => {
    const event = (seq: number, pad = 0) =>
      `${JSON.stringify({ type: 'prompt.submitted', sourceSeq: seq, data: { pad: 'x'.repeat(pad) } })}\n`;
    const events = (from: number, to: number, pad = 0) =>
      Array.from({ length: to - from + 1 }, (_, i) => event(from + i, pad)).join('');
    const after = (content: string, offset: number) => content.slice(offset).split('\n')[0];

    it('the mark follows the last event that was read, also to the end', () => {
      const chat = chatFile('cut', events(1, 4));
      const marks: Record<string, CaptureMark> = { [chat]: { offset: events(1, 2).length } };
      expect(updateMarks(marks, [chat], 1, true)).toBe(true);
      expect(marks[chat].seq).toBe(2);

      const cut = events(2, 9);
      fs.writeFileSync(chat, cut);
      updateMarks(marks, [chat], 1, true);
      expect(after(cut, marks[chat].offset)).toBe(event(3).trim());

      // Everything read is gone: all that is left is new.
      fs.writeFileSync(chat, events(7, 9));
      expect(updateMarks(marks, [chat], 1, true)).toBe(true);
      expect(marks[chat].offset).toBe(0);
      expect(updateMarks(marks, [chat], 1, true)).toBe(false); // settled

      // Nothing new is left.
      marks[chat] = { offset: size(chat), seq: 9 };
      fs.writeFileSync(chat, events(9, 9));
      updateMarks(marks, [chat], 1, true);
      expect(marks[chat]).toEqual({ offset: event(9).length, seq: 9 });
    });

    it('a file that only grew is looked at just before it is read; a smaller one at once', () => {
      const chat = chatFile('lazy', events(1, 4));
      const marks: Record<string, CaptureMark> = { [chat]: { offset: events(1, 2).length, seq: 2 } };
      updateMarks(marks, [chat], 1);
      fs.writeFileSync(chat, events(2, 9));
      expect(updateMarks(marks, [chat], 1)).toBe(false);
      fs.writeFileSync(chat, events(2, 4));
      expect(updateMarks(marks, [chat], 1)).toBe(true);
      expect(marks[chat].offset).toBe(event(2).length);
    });

    it('lines of one second without a number are not skipped', () => {
      const at = (n: number) =>
        `${JSON.stringify({ type: 'prompt.submitted', ts: '2026-12-24T10:00:00Z', data: { prompt: `said ${n}` } })}\n`;
      const chat = chatFile('second', at(1) + at(2) + at(3));
      const marks: Record<string, CaptureMark> = { [chat]: { offset: at(1).length + at(2).length } };
      updateMarks(marks, [chat], 1, true);
      writeCaptureState(stateFile, marks, silent);
      const cut = at(2) + at(3);
      fs.writeFileSync(chat, cut);
      updateMarks(marks, [chat], 1, true);
      expect(after(cut, marks[chat].offset)).toBe(at(3).trim());
    });

    it('the end of a waiting window follows too', () => {
      const chat = chatFile('held', events(1, 6));
      const marks: Record<string, CaptureMark> = {
        [chat]: {
          offset: events(1, 2).length,
          seq: 2,
          waiting: { since: 1, count: 1, end: events(1, 4).length, endSeq: 4 },
        },
      };
      const cut = events(2, 6);
      fs.writeFileSync(chat, cut);
      updateMarks(marks, [chat], 1, true);
      expect(after(cut, marks[chat].offset)).toBe(event(3).trim());
      expect(after(cut, marks[chat].waiting!.end)).toBe(event(5).trim());
    });

    it('a mark saved after a read keeps the number of that read, also when the file was cut since', () => {
      const chat = chatFile('slow', events(1, 4, 100_000));
      const marks: Record<string, CaptureMark> = { [chat]: { offset: 0 } };
      rememberPlaces(chat, 0, size(chat));
      marks[chat] = { offset: size(chat) };
      fs.writeFileSync(chat, events(3, 8, 100_000)); // during the model call
      writeCaptureState(stateFile, marks, silent);
      expect(marks[chat].seq).toBe(4);
      updateMarks(marks, [chat], 1, true);
      expect(marks[chat].offset).toBe(events(3, 4, 100_000).length);
    });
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
    expect(marks).toEqual({ [shrunk]: { offset: size(shrunk), turnsAccum: 0, seq: expect.any(Number), line: expect.any(String) }, [known]: { offset: 3 } });
  });
});

describe('marks that a program without the lock wrote', () => {
  const LINE = 'a line\n';
  const at = (offset: number): CaptureMark => ({ offset, turnsAccum: 0 });
  /** That program writes the file as a whole, without asking. */
  const old = (marks: object) => fs.writeFileSync(stateFile, JSON.stringify(marks));
  const mine = (marks: Record<string, CaptureMark>, holds?: (chat: string) => boolean) => {
    takeNewerMarks(marks, stateFile, silent, holds);
    return marks;
  };

  beforeEach(() => {
    writeCaptureState(stateFile, {}, silent);
  });

  it('takes one that is further, also for a chat without a mark', () => {
    const a = chatFile('a', LINE.repeat(3));
    const b = chatFile('b', LINE);
    old({ [a]: at(14), [b]: at(7) });
    expect(mine({ [a]: at(7) })).toEqual({ [a]: at(14), [b]: at(7) });
  });

  it('keeps its own when the other is behind, mid-line, past the end or damaged', () => {
    const a = chatFile('a', LINE.repeat(3));
    for (const other of [at(0), at(10), at(700), { offset: 'far' }, null]) {
      old({ [a]: other });
      expect(mine({ [a]: at(7) })).toEqual({ [a]: at(7) });
    }
  });

  it('does not take back what it wrote itself before a cut moved its mark down', () => {
    const a = chatFile('a', LINE.repeat(3));
    writeCaptureState(stateFile, { [a]: at(14) }, silent);
    expect(mine({ [a]: at(7) })).toEqual({ [a]: at(7) });
  });

  it('leaves a held chat alone, and looks again once it is free', () => {
    const a = chatFile('a', LINE.repeat(3));
    old({ [a]: at(14) });
    expect(mine({ [a]: at(7) }, () => true)).toEqual({ [a]: at(7) });
    expect(mine({ [a]: at(7) })).toEqual({ [a]: at(14) });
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

  it('two programs that take one stale lock at the same time: one gets it', async () => {
    const taker = `const { captureLock } = require(${JSON.stringify(path.join(__dirname, '..', 'dist', 'capture', 'capture-state.js'))});
      const [lockFile, at] = process.argv.slice(1);
      setTimeout(() => { process.stdout.write(String(captureLock(lockFile).take())); setTimeout(() => {}, 300); }, Number(at) - Date.now());`;
    for (let round = 0; round < 5; round++) {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 2 ** 22 + 1, token: 'old', since: 1 }));
      const old = new Date(Date.now() - 60 * 60_000);
      fs.utimesSync(lockFile, old, old);
      const at = Date.now() + 700;
      const answers = await Promise.all(
        [0, 1].map(
          () =>
            new Promise<string>((resolve) => {
              const child = spawn(process.execPath, ['-e', taker, lockFile, String(at)]);
              running.push(child);
              let out = '';
              child.stdout!.on('data', (data) => (out += data));
              child.on('close', () => resolve(out));
            }),
        ),
      );
      expect(answers.sort()).toEqual(['false', 'true']);
      fs.rmSync(lockFile);
    }
  }, 60_000);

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

describe('the marker of the agent_end hook', () => {
  const marker = () => path.join(path.dirname(stateFile), 'extract-hook.active');

  test('the marker is replaced in one step: an empty file means captures, so none may show while it is written', () => {
    const hook = hookSays(stateFile);
    hook.say(true);
    const first = fs.statSync(marker()).ino;
    // Held open, so that the number cannot be given to the new file.
    const fd = fs.openSync(marker(), 'r');
    hook.say(true);
    expect(fs.statSync(marker()).ino).not.toBe(first);
    fs.closeSync(fd);
  });

  test('only an empty marker says that the hook captures', () => {
    fs.mkdirSync(path.dirname(marker()), { recursive: true });
    fs.writeFileSync(marker(), 'later word');
    expect(hookMarker(stateFile)).toBeUndefined();
  });

  test('turns left behind an old hold are waited for an hour, not for ever', () => {
    hookSays(stateFile).say(true);
    const hook = hookSays(stateFile);
    expect(hook.moves()).toBe(false);
    hook.say(false);
    expect(hookMarker(stateFile)).toBeUndefined();
    expect(hookWantsAll(stateFile)).toBe(true);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 61 * 60_000);
    expect(hook.moves()).toBe(true);
    clock.mockRestore();
  });

  it('says capture or hold while it is fresh', () => {
    expect(hookMarker(stateFile)).toBeUndefined();
    const hook = hookSays(stateFile);
    hook.say(false);
    expect(fs.statSync(marker()).mode & 0o777).toBe(0o600);
    expect(hookMarker(stateFile)).toBe('capture');
    hook.say(true);
    expect(hookMarker(stateFile)).toBe('hold');
    age(marker(), HOOK_FRESH_MS + 1000);
    expect(hookMarker(stateFile)).toBeUndefined();
    hook.say(false);
    expect(hookMarker(stateFile)).toBe('capture');
    expect(hook.moves()).toBe(true);
  });

  it('a hold left by an earlier run: this one never lets the marks move past unread turns', () => {
    hookSays(stateFile).say(true);
    age(marker(), 7 * 24 * 3600_000);
    const hook = hookSays(stateFile);
    expect(hook.moves()).toBe(false);
    hook.say(true);
    expect(hookMarker(stateFile)).toBe('hold');
    hook.say(false);
    expect(hookMarker(stateFile)).toBeUndefined();
    expect(hook.moves()).toBe(false);
    // Nothing has read them yet: the next run waits too.
    expect(hookSays(stateFile).moves()).toBe(false);
    // Once a reader has caught up, the run after that one is as usual.
    hook.caughtUp();
    hook.say(false);
    expect(hookSays(stateFile).moves()).toBe(true);
  });

  it('a hold ends when something was stored, not when the reason passes', () => {
    const hook = hookSays(stateFile);
    expect(hook.holds(true, false)).toBe(true);
    expect(hook.holds(false, false)).toBe(true);
    hook.stored();
    expect(hook.holds(false, false)).toBe(false);
  });

  it('only a used-up allowance holds the other readers back: they could not store either', () => {
    const hook = hookSays(stateFile);
    hook.say(hook.holds(false, true));
    expect(hookMarker(stateFile)).toBeUndefined();
    // The hook's own memory is behind all the same, also for the next run.
    expect(hookSays(stateFile).moves()).toBe(false);
    hook.say(hook.holds(true, false));
    expect(hookMarker(stateFile)).toBe('hold');
    hook.stored();
    hook.say(hook.holds(false, true));
    expect(hookMarker(stateFile)).toBeUndefined();
  });

  it('never throws', () => {
    fs.writeFileSync(path.join(home, 'not-a-folder'), '');
    expect(() => hookSays(path.join(home, 'not-a-folder', 'extract-state.json')).say(false)).not.toThrow();
  });
});
