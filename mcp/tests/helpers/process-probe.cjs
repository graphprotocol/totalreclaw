/**
 * Loaded into the built server with `-r`: writes one line to TR_PROBE for each
 * request, each use of a file below ~/.totalreclaw or ~/.openclaw, and each key
 * derivation. Requests to relay.test are answered here, all others fail;
 * nothing leaves the process.
 */
const fs = require('node:fs');
const net = require('node:net');
const Module = require('node:module');

const append = fs.appendFileSync;
const note = (line) => append(process.env.TR_PROBE, `${line}\n`);

const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (input) => {
  const url = new URL(String(input?.url ?? input));
  note(`request ${url.host}${url.pathname}`);
  // A made-up answer to a model download would stay in the model cache of this checkout.
  if (url.host !== 'relay.test') throw new Error('no network in this test');
  if (url.pathname.startsWith('/v1/auth/')) return new Response('', { status: 404 }); // a relay without the login routes
  if (url.pathname === '/v1/billing/status') {
    return json({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, chain_id: 100, data_edge_address: `0x${'22'.repeat(20)}` });
  }
  return json({ success: true, user_id: 'u1', data: { facts: [], blindIndexes: [] } });
};
net.Socket.prototype.connect = function () {
  note('request socket');
  throw new Error('no network in this test');
};

for (const target of [fs, fs.promises]) {
  for (const name of Object.keys(target)) {
    const real = target[name];
    if (typeof real !== 'function' || /^[A-Z_]/.test(name)) continue;
    target[name] = Object.assign(function (...args) {
      if (/[\\/]\.(totalreclaw|openclaw)([\\/]|$)/.test(String(args[0]))) note(`file ${name}`);
      return real.apply(this, args);
    }, real);
  }
}

const load = Module._load;
const wrapped = new Map(); // two core versions can be installed side by side
Module._load = function (request, ...rest) {
  const loaded = load.call(this, request, ...rest);
  if (request !== '@totalreclaw/core') return loaded;
  if (!wrapped.has(loaded)) wrapped.set(loaded, new Proxy(loaded, {
    get(target, name) {
      const value = target[name];
      if (typeof value !== 'function' || !/derive|sign/i.test(String(name))) return value;
      return (...args) => {
        note(`derive ${String(name)}`);
        return value(...args);
      };
    },
  }));
  return wrapped.get(loaded);
};
