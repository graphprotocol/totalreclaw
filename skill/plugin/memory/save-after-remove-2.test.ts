// scanner-sim: allow (test only; not in the npm package)
/** The second part of save-after-remove.test.ts, in its own process. */
process.env.SAVE_AFTER_REMOVE_PART = '2';
await import('./save-after-remove.test.js');
export {};
