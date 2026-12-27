/**
 * The reader of the session files: which chats are read after a start, and that
 * two programs on one machine never read the same message.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTrajectoryPoller, type TrajectoryPollerDeps } from '../src/trajectory-poller';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A pid that no process has (above the largest pid of Linux and macOS). */
const NO_PID = 2 ** 22 + 1;

let home: string;
let stateFile: string;
let lockFile: string;
const origHomedir = os.homedir;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-reader-'));
  stateFile = path.join(home, '.totalreclaw', 'extract-state.json');
  lockFile = path.join(home, '.totalreclaw', 'extract-state.lock');
  (os as unknown as { homedir: () => string }).homedir = () => home;
  // The group rule has run here before, so no chat of these tests is from before it.
  fs.mkdirSync(path.join(home, '.totalreclaw'));
  fs.writeFileSync(path.join(home, '.totalreclaw', 'groups-marks.json'), JSON.stringify({ marks: {}, gateSince: 0 }));
});
afterEach(() => {
  (os as unknown as { homedir: () => string }).homedir = origHomedir;
  fs.rmSync(home, { recursive: true, force: true });
});

/** Append turns `from`..`to`, said `ago` ms ago, to the chat `id`; returns the user messages. */
function chat(id: string, from: number, to: number, ago = 0): string[] {
  const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions.json'), '{}');
  const texts: string[] = [];
  let lines = '';
  for (let i = from; i <= to; i++) {
    texts.push(`${id} message ${i}`);
    // Real lines carry the time of the event.
    const ts = new Date(Date.now() - ago).toISOString();
    lines += `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', ts, data: { prompt: `${id} message ${i}` } })}\n`;
    lines += `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'model.completed', data: { assistantTexts: ['ok'] } })}\n`;
  }
  fs.appendFileSync(path.join(dir, `${id}.trajectory.jsonl`), lines);
  return texts;
}

describe('which chats are read', () => {
  let read: string[];
  let paired: boolean;
  const handles: Array<ReturnType<typeof startTrajectoryPoller>> = [];

  beforeEach(() => {
    read = [];
    paired = true;
  });
  afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
  });

  const start = () => {
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => !paired,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async (messages) => {
        read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        return [];
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => facts.length,
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    handles.push(handle);
    return handle;
  };
  /** One poll reads at most one chat. */
  const polls = async (handle: ReturnType<typeof start>, count = 4) => {
    await sleep(5); // a chat written before the first poll is older than the start
    for (let i = 0; i < count; i++) await handle.pollOnce();
  };
  /** The program is gone without a stop: its lock stays, with a pid that nobody has. */
  const crash = (ago = 4 * 60_000) => {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    fs.writeFileSync(lockFile, JSON.stringify({ pid: NO_PID, token: 'gone', since: 0 }));
    const then = new Date(Date.now() - ago);
    fs.utimesSync(lockFile, then, then);
  };

  it('a chat from before the first start stays out; one that appears later is read from its beginning', async () => {
    chat('old', 1, 2);
    const poller = start();
    await polls(poller);
    const fresh = chat('new', 1, 2);
    await polls(poller);
    expect(read).toEqual(fresh);
  });

  it('a new chat gets its mark at the poll that sees it, also below the turn limit', async () => {
    const poller = start();
    await polls(poller, 1);
    const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'half.trajectory.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type: 'prompt.submitted', ts: new Date().toISOString(), data: { prompt: 'hello' } })}\n`);
    await polls(poller, 1);
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf-8'))[file]).toEqual({ offset: 0, turnsAccum: 0 });
  });

  it('after a normal stop, a chat that appeared before the stop is read; one from the time off is not', async () => {
    chat('known', 1, 1);
    const first = start();
    await polls(first);
    const late = chat('late', 1, 2);
    first.stop();
    chat('while-off', 1, 2);
    const meanwhile = chat('known', 2, 2);
    // Off for a day: the files are older, the marks decide.
    await polls(start());
    expect(read.sort()).toEqual([...late, ...meanwhile].sort());
  });

  it('after a crash, a chat born just then is read from its start; an older one without a mark from its end', async () => {
    chat('known', 1, 1);
    await polls(start());
    crash(); // the last renewal was 4 minutes ago
    chat('older', 1, 2, 10 * 60_000);
    const born = chat('unseen', 1, 2, 4 * 60_000 + 30_000);
    const meanwhile = chat('known', 2, 2);
    await polls(start());
    expect(read.sort()).toEqual([...born, ...meanwhile].sort());
  });

  it('a lock that was left a day ago gives no chat from the time since', async () => {
    crash(24 * 60 * 60_000);
    chat('meanwhile', 1, 2, 60_000);
    await polls(start());
    expect(read).toEqual([]);
  });

  it('after a crash, a chat from before the pairing is still not read', async () => {
    crash();
    paired = false;
    const poller = start();
    await polls(poller, 1);
    chat('early', 1, 2);
    await sleep(5);
    paired = true;
    await polls(poller);
    expect(read).toEqual([]);
  });

  it('chats from the time without pairing stay out; one that appears after pairing is read', async () => {
    const poller = start();
    await polls(poller, 1);
    paired = false;
    await polls(poller, 1);
    expect(fs.existsSync(lockFile)).toBe(false);
    chat('unpaired', 1, 2);
    paired = true;
    await polls(poller);
    const later = chat('later', 1, 2);
    await polls(poller);
    expect(read).toEqual(later);
  });

  it('a chat that began before the pairing stays out, also before the first read', async () => {
    paired = false;
    const poller = start();
    await sleep(5);
    chat('early', 1, 2); // after the program start, before the pairing
    await polls(poller, 1);
    paired = true;
    await polls(poller);
    expect(read).toEqual([]);
    const later = chat('early', 3, 4);
    await polls(poller);
    expect(read).toEqual(later);
  });

  it('a program that does not hold the lock reads nothing and writes nothing', async () => {
    await polls(start(), 1);
    const second = start();
    chat('new', 1, 2);
    const before = fs.readFileSync(lockFile, 'utf-8');
    await polls(second);
    expect(read).toEqual([]);
    expect(fs.readFileSync(lockFile, 'utf-8')).toBe(before);
  });

  it('a holder that lost the lock during the model call stores nothing and leaves the state file', async () => {
    let stored = 0;
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async () => {
        fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, token: 'other', since: 0 }));
        return [{ text: 'a fact', importance: 8 }];
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => (stored += facts.length),
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    handles.push(handle);
    await handle.pollOnce();
    await sleep(5);
    chat('new', 1, 2);
    await handle.pollOnce();
    expect(stored).toBe(0);
    const marks = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    expect(Object.values(marks)).toEqual([{ offset: 0, turnsAccum: 0 }]);
  });
});

describe('a chat whose agent gets no automatic memory', () => {
  it('waits where it is, and is read once the agent may be', async () => {
    let off = true;
    const read: string[] = [];
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      agentOff: (file) => off && path.basename(path.dirname(path.dirname(file))) === 'main',
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async (messages) => {
        read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        return [];
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => facts.length,
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    try {
      // The first poll must be done: a chat written before it counts as old.
      await handle.pollOnce();
      await sleep(100);
      await handle.pollOnce();
      const texts = chat('mine', 1, 2);
      await sleep(5);
      await handle.pollOnce();
      expect(read).toEqual([]);
      off = false;
      // A poll that meets one still running does nothing, so more than one.
      for (let i = 0; i < 40 && read.length < texts.length; i++) {
        await handle.pollOnce();
        await sleep(25);
      }
      expect(read).toEqual(texts);
    } finally {
      handle.stop();
    }
  });
});

describe('without a model', () => {
  it('the lock is left free, and chats from that time stay out', async () => {
    let model = true;
    const read: string[] = [];
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      hasModel: () => model,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async (messages) => {
        read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        return [];
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => facts.length,
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    try {
      await handle.pollOnce();
      model = false;
      await handle.pollOnce();
      expect(fs.existsSync(lockFile)).toBe(false);
      chat('without', 1, 2);
      await sleep(5);
      await handle.pollOnce(); // still no model: what was said until now stays out
      model = true;
      await handle.pollOnce();
      // A chat of the same millisecond as the cut-off does not count as newer (#1282).
      await sleep(2);
      const later = chat('later', 1, 2);
      await handle.pollOnce();
      expect(read).toEqual(later);
    } finally {
      handle.stop();
    }
  });
  it('facts that wait are still written, then the lock goes; a chat from that time stays out', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    let model = true;
    let fail = true;
    let written = 0;
    const read: string[] = [];
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      hasModel: () => model,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async (messages) => {
        read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        return [{ text: 'likes tea', type: 'preference', importance: 8, action: 'ADD' }] as never;
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => {
        if (fail) throw new Error('relay down');
        written += facts.length;
        return facts.length;
      },
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    try {
      await handle.pollOnce();
      now += 5;
      const said = chat('said', 1, 1);
      await handle.pollOnce();
      model = false;
      await handle.pollOnce();
      expect(fs.existsSync(lockFile)).toBe(true);
      now += 5;
      chat('meanwhile', 1, 1);
      now += 31 * 60_000;
      fail = false;
      await handle.pollOnce();
      expect(written).toBe(1);
      expect(fs.existsSync(lockFile)).toBe(false);
      model = true;
      now += 5;
      await handle.pollOnce();
      now += 5;
      const later = chat('later', 1, 1);
      await handle.pollOnce();
      expect(read).toEqual([...said, ...later]);
    } finally {
      handle.stop();
      clock.mockRestore();
    }
  });
});

describe('a chat file that OpenClaw cuts at the front', () => {
  it('each turn is read once', async () => {
    const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions.json'), '{}');
    const file = path.join(dir, 'long.trajectory.jsonl');
    let lines: string[] = [];
    let seq = 0;
    const event = (type: string, data: object) =>
      `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type, ts: new Date().toISOString(), sourceSeq: ++seq, data })}\n`;
    const read: string[] = [];
    const handle = startTrajectoryPoller(
      {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        ensureInitialized: async () => {},
        isPairingPending: () => false,
        isImportActive: () => false,
        getExtractInterval: () => 1,
        getMaxFactsPerExtraction: () => 10,
        isDedupEnabled: () => false,
        getDedupCandidates: async () => [],
        runExtraction: async (messages) => {
          read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
          return [];
        },
        filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
        persistFacts: async (facts) => facts.length,
        isStored: async () => false,
      },
      { pollIntervalMs: 3_600_000, stateFile },
    );
    try {
      await handle.pollOnce();
      await sleep(5);
      const said: string[] = [];
      for (let turn = 1; turn <= 12; turn++) {
        said.push(`turn ${turn}`);
        lines.push(event('prompt.submitted', { prompt: `turn ${turn}` }), event('model.completed', { assistantTexts: ['ok'] }));
        lines = lines.slice(-6); // the oldest lines go
        fs.writeFileSync(file, lines.join(''));
        await handle.pollOnce();
      }
      expect(read).toEqual(said);
    } finally {
      handle.stop();
    }
  });
});

describe('a chat file that is cut while a write keeps failing', () => {
  it('keeps its place: every turn is stored', async () => {
    const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions.json'), '{}');
    const file = path.join(dir, 'long.trajectory.jsonl');
    let lines: string[] = [];
    let seq = 0;
    const event = (type: string, data: object) =>
      `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type, ts: new Date().toISOString(), sourceSeq: ++seq, data })}\n`;
    const say = (turn: number) => {
      lines.push(event('prompt.submitted', { prompt: `turn ${turn}` }), event('model.completed', { assistantTexts: ['ok'] }));
      fs.writeFileSync(file, lines.join(''));
    };
    let down = true;
    const written: string[] = [];
    const handle = startTrajectoryPoller(
      {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        ensureInitialized: async () => {},
        isPairingPending: () => false,
        isImportActive: () => false,
        getExtractInterval: () => 1,
        getMaxFactsPerExtraction: () => 10,
        isDedupEnabled: () => false,
        getDedupCandidates: async () => [],
        runExtraction: async (messages) =>
          messages.filter((m) => m.role === 'user').map((m) => ({ text: m.content, type: 'claim', importance: 8 })),
        filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
        persistFacts: async (facts) => {
          if (down) throw new Error('not stored');
          written.push(...facts.map((f) => f.text));
          return facts.length;
        },
        isStored: async () => false,
      },
      { pollIntervalMs: 3_600_000, stateFile },
    );
    const retry = async () => {
      handle.marks()![file].retryAt = 1;
      await handle.pollOnce();
    };
    try {
      await handle.pollOnce();
      await sleep(5);
      say(1);
      say(2);
      await handle.pollOnce();
      await retry(); // fails twice
      lines = lines.slice(2); // the oldest turn goes
      say(3);
      await retry();
      down = false;
      await retry();
      await handle.pollOnce();
      expect(written).toEqual(['turn 1', 'turn 2', 'turn 3']);
    } finally {
      handle.stop();
    }
  });
});

describe('the state file disappears while the reader runs', () => {
  it('nothing is read again', async () => {
    let calls = 0;
    const handle = startTrajectoryPoller(
      {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        ensureInitialized: async () => {},
        isPairingPending: () => false,
        isImportActive: () => false,
        getExtractInterval: () => 1,
        getMaxFactsPerExtraction: () => 10,
        isDedupEnabled: () => false,
        getDedupCandidates: async () => [],
        runExtraction: async () => {
          calls++;
          return [];
        },
        filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
        persistFacts: async (facts) => facts.length,
        isStored: async () => false,
      },
      { pollIntervalMs: 3_600_000, stateFile },
    );
    try {
      await handle.pollOnce();
      await sleep(5);
      chat('a', 1, 2);
      await handle.pollOnce();
      fs.rmSync(stateFile);
      await handle.pollOnce();
      expect(calls).toBe(1);
    } finally {
      handle.stop();
    }
  });
});

describe('a state file that cannot be written', () => {
  it('stops the model calls until a save works', async () => {
    let calls = 0;
    const deps: TrajectoryPollerDeps = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async () => {
        calls++;
        return [];
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => facts.length,
      isStored: async () => false,
    };
    const handle = startTrajectoryPoller(deps, { pollIntervalMs: 3_600_000, stateFile });
    try {
      await handle.pollOnce();
      fs.mkdirSync(stateFile); // nothing can be renamed over a folder
      await sleep(5);
      chat('a', 1, 2);
      chat('b', 1, 2);
      await handle.pollOnce();
      await handle.pollOnce();
      expect(calls).toBe(0);
      fs.rmdirSync(stateFile);
      await handle.pollOnce();
      expect(calls).toBe(1);
    } finally {
      handle.stop();
    }
  });
});

describe('two real processes', () => {
  const running: ChildProcess[] = [];
  let log: string;
  beforeEach(() => {
    log = path.join(home, 'stored.log');
  });
  afterEach(() => {
    for (const child of running.splice(0)) child.kill('SIGKILL');
  });

  const start = (): ChildProcess => {
    const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'poller-process.cjs'), stateFile, log], {
      env: { ...process.env, HOME: home },
      stdio: 'ignore',
    });
    running.push(child);
    return child;
  };
  const stored = () =>
    (fs.existsSync(log) ? fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean) : []).map((line) => {
      const [pid, text] = line.split('\t');
      return { pid: Number(pid), text };
    });
  const until = async (count: number) => {
    for (let i = 0; i < 800 && stored().length < count; i++) await sleep(25);
    await sleep(600); // long enough for a second copy to appear
  };
  /** Two processes, one of them with the lock. */
  const two = async () => {
    start();
    start();
    for (let i = 0; i < 400 && !fs.existsSync(lockFile); i++) await sleep(25);
    await sleep(800); // the other one has started and waits
  };

  it('no message is extracted twice', async () => {
    await two();
    const texts = ['s1', 's2', 's3', 's4'].flatMap((id) => chat(id, 1, 2));
    await until(texts.length);
    texts.push(...chat('s1', 3, 4), ...chat('s2', 3, 3));
    await until(texts.length);
    expect(stored().map((s) => s.text).sort()).toEqual(texts.sort());
    expect(new Set(stored().map((s) => s.pid)).size).toBe(1);
  }, 60_000);

  it('a killed holder is replaced, and a finished chat stays finished', async () => {
    await two();
    const old = chat('s1', 1, 2);
    await until(old.length);
    const holder = JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid;
    const other = running.find((c) => c.pid !== holder)!;
    running.find((c) => c.pid === holder)!.kill('SIGKILL');
    // The file is absent or empty for a moment while the other process takes it over.
    const held = () => {
      try {
        return JSON.parse(fs.readFileSync(lockFile, 'utf-8')).pid === other.pid;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 400 && !held(); i++) await sleep(25);
    expect(held()).toBe(true);
    await sleep(200);
    const fresh = chat('s2', 1, 2);
    await until(old.length + fresh.length);
    expect(stored().map((s) => s.text).sort()).toEqual([...old, ...fresh].sort());
    expect(stored().filter((s) => fresh.includes(s.text)).every((s) => s.pid === other.pid)).toBe(true);
  }, 60_000);

  it('a normal end by signal gives the lock up', async () => {
    const child = start();
    for (let i = 0; i < 400 && !fs.existsSync(lockFile); i++) await sleep(25);
    await sleep(200);
    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.on('exit', (_c, signal) => resolve(signal)));
    expect(code).toBe('SIGTERM');
    expect(fs.existsSync(lockFile)).toBe(false);
  }, 60_000);
});

describe('turns behind an old hold', () => {
  it('are read at once, not in pieces', async () => {
    const said = chat('held', 1, 9);
    const file = path.join(home, '.openclaw', 'agents', 'main', 'sessions', 'held.trajectory.jsonl');
    fs.writeFileSync(stateFile, JSON.stringify({ [file]: { offset: 0, turnsAccum: 0 } }), { mode: 0o600 });
    fs.writeFileSync(path.join(home, '.totalreclaw', 'extract-hook.active'), 'left');
    const r = reader();
    try {
      await r.handle.pollOnce();
      expect(r.read).toEqual(said);
    } finally {
      r.handle.stop();
    }
  });
});

describe('the cut-off after a time without a model (#1282)', () => {
  /** A reader whose model can be taken away; no poll runs on its own. */
  function modelReader() {
    const state = { model: true, paired: true };
    const r = reader({ hasModel: () => state.model, isPairingPending: () => !state.paired });
    return { ...r, state };
  }

  it.each(['at once', 'after a poll that could not read the state file'])(
    'a chat begun after the last poll without a model is read: %s',
    async (when) => {
      const r = modelReader();
      try {
        await r.handle.pollOnce();
        r.state.model = false;
        await r.handle.pollOnce();
        await sleep(2);
        const back = chat('back', 1, 2);
        r.state.model = true;
        if (when !== 'at once') fs.writeFileSync(stateFile, '{', { mode: 0o600 });
        for (let i = 0; i < 4; i++) await r.handle.pollOnce();
        expect(r.read).toEqual(back);
      } finally {
        r.handle.stop();
      }
    },
  );

  it('an unpaired time inside a refused version stays out', async () => {
    const state = { refused: false, paired: true };
    const r = reader({ isRefused: () => state.refused, isPairingPending: () => !state.paired });
    try {
      await r.handle.pollOnce();
      state.refused = true;
      state.paired = false;
      await r.handle.pollOnce();
      await sleep(2);
      chat('unpaired', 1, 2);
      await sleep(2);
      state.paired = true;
      state.refused = false;
      for (let i = 0; i < 3; i++) await r.handle.pollOnce();
      expect(r.read).toEqual([]);
    } finally {
      r.handle.stop();
    }
  });

  it('what was said before the pairing still stays out', async () => {
    const r = modelReader();
    try {
      r.state.paired = false;
      await r.handle.pollOnce();
      await sleep(2);
      chat('before', 1, 2);
      await sleep(2);
      r.state.paired = true;
      for (let i = 0; i < 3; i++) await r.handle.pollOnce();
      expect(r.read).toEqual([]);
    } finally {
      r.handle.stop();
    }
  });
});

describe('without a model, with facts that wait, in a file that gets cut', () => {
  it('the facts are written, each turn is read once, and a chat from that time stays out', async () => {
    let now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions.json'), '{}');
    const file = path.join(dir, 'long.trajectory.jsonl');
    let lines: string[] = [];
    let seq = 0;
    const event = (type: string, data: object) =>
      `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type, ts: new Date(now).toISOString(), sourceSeq: ++seq, data })}\n`;
    const say = (turn: number) => {
      lines.push(event('prompt.submitted', { prompt: `turn ${turn}` }), event('model.completed', { assistantTexts: ['ok'] }));
      fs.writeFileSync(file, lines.join(''));
    };
    let model = true;
    let fail = false;
    let written = 0;
    const read: string[] = [];
    const handle = startTrajectoryPoller(
      {
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        ensureInitialized: async () => {},
        isPairingPending: () => false,
        hasModel: () => model,
        isImportActive: () => false,
        getExtractInterval: () => 1,
        getMaxFactsPerExtraction: () => 10,
        isDedupEnabled: () => false,
        getDedupCandidates: async () => [],
        runExtraction: async (messages) => {
          read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
          return [{ text: 'likes tea', type: 'preference', importance: 8, action: 'ADD' }] as never;
        },
        filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
        persistFacts: async (facts) => {
          if (fail) throw new Error('relay down');
          written += facts.length;
          return facts.length;
        },
        isStored: async () => false,
      },
      { pollIntervalMs: 3_600_000, stateFile },
    );
    try {
      await handle.pollOnce();
      now += 5;
      say(1);
      await handle.pollOnce();
      fail = true;
      say(2);
      await handle.pollOnce();
      model = false;
      await handle.pollOnce();
      lines = lines.slice(2); // the oldest lines go
      fs.writeFileSync(file, lines.join(''));
      now += 5;
      chat('meanwhile', 1, 1);
      now += 31 * 60_000;
      fail = false;
      await handle.pollOnce();
      expect(written).toBe(2);
      expect(fs.existsSync(lockFile)).toBe(false);
      model = true;
      now += 5;
      await handle.pollOnce();
      say(3);
      await handle.pollOnce();
      await handle.pollOnce();
      expect(read).toEqual(['turn 1', 'turn 2', 'turn 3']);
      expect(written).toBe(3);
    } finally {
      handle.stop();
      clock.mockRestore();
    }
  });
});

/** A poller that stores nothing while `fail`; `over` replaces parts of the server. */
function reader(over: Partial<TrajectoryPollerDeps> = {}, pollIntervalMs = 3_600_000) {
  const seen = { read: [] as string[], warns: [] as string[] };
  const handle = startTrajectoryPoller(
    {
      logger: { info: () => {}, warn: (m: string) => seen.warns.push(m), error: () => {} },
      ensureInitialized: async () => {},
      isPairingPending: () => false,
      isImportActive: () => false,
      getExtractInterval: () => 1,
      getMaxFactsPerExtraction: () => 10,
      isDedupEnabled: () => false,
      getDedupCandidates: async () => [],
      runExtraction: async (messages) => {
        seen.read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        return [{ text: 'likes tea', type: 'preference', importance: 8, action: 'ADD' }] as never;
      },
      filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
      persistFacts: async (facts) => facts.length,
      isStored: async () => false,
      ...over,
    },
    { pollIntervalMs, stateFile },
  );
  return { handle, ...seen };
}
const markOf = (id: string) => {
  const marks = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as Record<string, { offset: number }>;
  return Object.entries(marks).find(([file]) => file.endsWith(`${id}.trajectory.jsonl`))?.[1];
};

it('a chat that begins during a long poll is not lost when the program is killed in that poll', async () => {
  const real = Date.now.bind(Date);
  // The first program started ten minutes ago.
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => real() - 10 * 60_000);
  let answer: () => void = () => {};
  const first = reader(
    { runExtraction: () => new Promise((resolve) => (answer = () => resolve([]))) },
    20,
  );
  clock.mockRestore();
  let second: ReturnType<typeof reader> | undefined;
  try {
    chat('first', 1, 1);
    const poll = first.handle.pollOnce();
    await sleep(30);
    const during = chat('during', 1, 2, 8 * 60_000);
    await sleep(100); // ticks of the poll timer
    expect(markOf('during')).toMatchObject({ offset: 0 });
    // Killed: the lock stays, last renewed 4 minutes ago.
    fs.writeFileSync(lockFile, JSON.stringify({ pid: NO_PID, token: 'gone', since: 0 }));
    const then = new Date(Date.now() - 4 * 60_000);
    fs.utimesSync(lockFile, then, then);
    second = reader();
    await second.handle.pollOnce();
    await second.handle.pollOnce();
    expect(second.read).toEqual(expect.arrayContaining(during));
    answer();
    await poll;
  } finally {
    first.handle.stop();
    second?.handle.stop();
  }
});

it('marks that are not saved keep the lock until a save works', async () => {
  let model = true;
  const r = reader({ hasModel: () => model });
  try {
    await r.handle.pollOnce();
    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile, { recursive: true }); // nothing can be renamed over a folder
    await sleep(5);
    chat('a', 1, 2);
    await r.handle.pollOnce();
    model = false;
    await r.handle.pollOnce();
    expect(fs.existsSync(lockFile)).toBe(true);
    fs.rmdirSync(stateFile);
    await r.handle.pollOnce();
    expect(markOf('a')).toMatchObject({ offset: 0 });
    expect(fs.existsSync(lockFile)).toBe(false);
  } finally {
    r.handle.stop();
  }
});

it.each(['not paired', 'an import runs'])('facts that wait are given up after 24 hours also while %s', async (why) => {
  let now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
  let away = false;
  const r = reader({
    isPairingPending: () => away && why === 'not paired',
    isImportActive: () => away && why === 'an import runs',
    persistFacts: async () => {
      throw new Error('relay down');
    },
  });
  try {
    await r.handle.pollOnce();
    now += 5;
    chat('a', 1, 1);
    await r.handle.pollOnce();
    away = true;
    await r.handle.pollOnce();
    expect(fs.existsSync(lockFile)).toBe(true);
    now += 25 * 60 * 60_000;
    await r.handle.pollOnce();
    expect(r.warns.join('\n')).toContain('gave up on 1 waiting facts (after 24 hours)');
    expect(fs.existsSync(lockFile)).toBe(false);
  } finally {
    r.handle.stop();
    clock.mockRestore();
  }
});

it('a restart while a write fails stores no turn twice', async () => {
  const dir = path.join(home, '.openclaw', 'agents', 'main', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions.json'), '{}');
  const file = path.join(dir, 'long.trajectory.jsonl');
  let seq = 0;
  const say = (from: number, to: number) => {
    let lines = '';
    for (let turn = from; turn <= to; turn++) {
      const line = (type: string, data: object) =>
        `${JSON.stringify({ sessionKey: 'agent:main:telegram:direct:1', type, ts: new Date().toISOString(), sourceSeq: ++seq, data })}\n`;
      lines += line('prompt.submitted', { prompt: `turn ${turn}` }) + line('model.completed', { assistantTexts: ['ok'] });
    }
    fs.appendFileSync(file, lines);
  };
  const first = reader({
    persistFacts: async () => {
      throw new Error('relay down');
    },
  });
  await first.handle.pollOnce();
  await sleep(5);
  say(1, 4);
  await first.handle.pollOnce();
  first.handle.stop(); // the facts were only in memory
  say(5, 7);
  // Later, when the wait before the next write is over.
  const later = Date.now() + 10 * 60_000;
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
  const second = reader();
  try {
    // A backlog, so one piece a poll.
    for (let i = 0; i < 8; i++) await second.handle.pollOnce();
    expect(second.read).toEqual([1, 2, 3, 4, 5, 6, 7].map((turn) => `turn ${turn}`));
  } finally {
    second.handle.stop();
    clock.mockRestore();
  }
});

describe('beside a program without the lock', () => {
  /** It reads a chat to its end and writes that into the state file. */
  const oldReads = (id: string) => {
    const file = path.join(home, '.openclaw', 'agents', 'main', 'sessions', `${id}.trajectory.jsonl`);
    const marks = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    marks[file] = { offset: fs.statSync(file).size, turnsAccum: 0 };
    fs.writeFileSync(stateFile, JSON.stringify(marks));
  };

  it('what it read is not read again', async () => {
    const r = reader();
    try {
      await r.handle.pollOnce();
      await sleep(5);
      const first = chat('a', 1, 2);
      await r.handle.pollOnce();
      chat('a', 3, 4);
      oldReads('a');
      await r.handle.pollOnce();
      const last = chat('a', 5, 5);
      await r.handle.pollOnce();
      expect(r.read).toEqual([...first, ...last]);
    } finally {
      r.handle.stop();
    }
  });

  it('its mark for another chat stays when this one saves after a long model call', async () => {
    const read: string[] = [];
    const r = reader({
      runExtraction: async (messages) => {
        read.push(...messages.filter((m) => m.role === 'user').map((m) => m.content));
        oldReads(read[0].startsWith('a ') ? 'b' : 'a');
        return [];
      },
    });
    try {
      await r.handle.pollOnce();
      await sleep(5);
      chat('a', 1, 1);
      chat('b', 1, 1);
      await r.handle.pollOnce();
      await r.handle.pollOnce();
      expect(read).toHaveLength(1);
    } finally {
      r.handle.stop();
    }
  });

  it('a chat with facts that wait keeps its own mark', async () => {
    const r = reader({
      persistFacts: async () => {
        throw new Error('relay down');
      },
    });
    try {
      await r.handle.pollOnce();
      await sleep(5);
      chat('a', 1, 1);
      await r.handle.pollOnce();
      oldReads('a');
      chat('b', 1, 1); // a save happens
      await r.handle.pollOnce();
      expect(markOf('a')).toMatchObject({ offset: 0, waiting: { count: 1 } });
    } finally {
      r.handle.stop();
    }
  });
});
