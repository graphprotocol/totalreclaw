// One real process that uses the built lock and state file the way a reader of
// the session files does. The "chat" is a queue file, one item per line; the
// mark counts the items done. Each item goes to a log with the pid.
const fs = require('node:fs');
const { captureLock, lockPathFor, readCaptureState, writeCaptureState } = require('../../dist/capture/capture-state.js');

const [stateFile, queue, log] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lock = captureLock(lockPathFor(stateFile), { goneMs: 500, staleMs: 2000 });
const quiet = { warn: (m) => process.stderr.write(`${m}\n`) };

(async () => {
  for (;;) {
    await sleep(20);
    if (!lock.take()) continue;
    const state = readCaptureState(stateFile, quiet);
    if (!state) continue;
    const done = state[queue]?.offset ?? 0;
    const items = fs.readFileSync(queue, 'utf-8').split('\n').filter(Boolean);
    if (done >= items.length) continue;
    await sleep(300); // the model call
    state[queue] = { offset: done + 1 };
    // The module decides: the item counts only when its mark could be written.
    if (!writeCaptureState(stateFile, state, quiet, lock.isMine)) continue;
    fs.appendFileSync(log, `${process.pid}\t${items[done]}\n`);
  }
})();
