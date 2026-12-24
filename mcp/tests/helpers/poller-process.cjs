// One real process that runs the built capture loop, with stand-ins for the
// model and the vault: each user message is one "fact", appended to a log.
const fs = require('node:fs');
const path = require('node:path');
const { startTrajectoryPoller } = require('../../dist/trajectory-poller.js');

const [stateFile, log] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const handle = startTrajectoryPoller(
  {
    logger: { info: () => {}, warn: (m) => process.stderr.write(`${m}\n`), error: (m) => process.stderr.write(`${m}\n`) },
    ensureInitialized: async () => {},
    isPairingPending: () => false,
    isImportActive: () => false,
    getExtractInterval: () => 1,
    getMaxFactsPerExtraction: () => 10,
    isDedupEnabled: () => false,
    getDedupCandidates: async () => [],
    runExtraction: async (messages) => {
      await sleep(150); // long enough for the other process to poll meanwhile
      return messages.filter((m) => m.role === 'user').map((m) => ({ text: m.content, importance: 8 }));
    },
    filterByImportance: (facts) => ({ kept: facts, dropped: 0 }),
    persistFacts: async (facts) => {
      fs.appendFileSync(log, facts.map((f) => `${process.pid}\t${f.text}\n`).join(''));
      return facts.length;
    },
    isStored: async () => false,
  },
  { pollIntervalMs: 100, stateFile, lockTimes: { goneMs: 500, staleMs: 20_000 } },
);

(async () => {
  for (;;) {
    await handle.pollOnce();
    await sleep(25);
  }
})();
