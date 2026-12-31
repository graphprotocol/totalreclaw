/**
 * Staging only (see ../staging-only-fetch.cjs), and every bundler call that sends
 * or prices an operation goes to the file TR_OPLOG names: the operation hash or
 * the error, never a body.
 */
require('../staging-only-fetch.cjs');
const fs = require('node:fs');
const LOG = process.env.TR_OPLOG;
const guarded = globalThis.fetch;
globalThis.fetch = async function logged(input, init) {
  const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
  let method;
  if (url.includes('/v1/bundler')) {
    try { method = JSON.parse(String(init?.body ?? await input.clone().text())).method; } catch { /* not JSON-RPC */ }
  }
  const res = await guarded(input, init);
  if (LOG && method && /sendUserOperation|sponsor|estimate|Receipt/i.test(method)) {
    const json = await res.clone().json().catch(() => null);
    const error = json?.error ? String(json.error.message ?? json.error).slice(0, 200) : res.ok ? undefined : `HTTP ${res.status}`;
    const op = /sendUserOperation/.test(method) && typeof json?.result === 'string' ? json.result : undefined;
    const success = /Receipt/.test(method) && json?.result ? json.result.success : undefined;
    if (op || error || success === false) {
      fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), method, op, error, success }) + '\n');
    }
  }
  return res;
};
