/** A vault that cannot be read is never an empty vault. Run: npx tsx subgraph/failed-reads.test.ts */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Mode = 'ok' | 'errors' | 'limited' | 'silent' | 'half';
let mode: Mode = 'ok';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (mode === 'silent') return;
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (mode === 'limited') return send(429, { error_code: 'rate_limited' });
    if (mode === 'errors') return send(200, { errors: [{ message: 'indexing_error' }] });
    const { query } = JSON.parse(body) as { query: string };
    if (/BroadenedSearch|GetFactById/.test(query)) return send(200, { data: { facts: [] } });
    if (/FactCount/.test(query)) return send(200, { data: { globalStates: [] } });
    return send(200, { data: { blindIndexes: [] } });
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.TOTALRECLAW_SERVER_URL = url;

const search = await import('./subgraph-search.js');
const { searchSubgraph, searchSubgraphBroadened, fetchFactById, getSubgraphFactCount, VaultReadError } = search;
const owner = `0x${'1'.repeat(40)}`;
const id = '01900000-0000-7000-8000-000000000001';
const reads = {
  search: () => searchSubgraph(owner, ['a'], 10),
  broadened: () => searchSubgraphBroadened(owner, 10),
  byId: () => fetchFactById(owner, id),
};
const failsWith = async (cause: RegExp) => {
  for (const [name, read] of Object.entries(reads)) {
    await assert.rejects(read(), (e: Error) => e instanceof VaultReadError
      && e.message.startsWith(search.READ_FAILED_MESSAGE) && cause.test(e.message), name);
  }
  assert.equal(await getSubgraphFactCount(owner), 0);
};

// An empty vault reads as empty.
assert.deepEqual(await reads.search(), []);
assert.deepEqual(await reads.broadened(), []);
assert.equal(await reads.byId(), null);

mode = 'errors';
await failsWith(/no data/);
mode = 'limited';
await failsWith(/reads are limited for now, HTTP 429/);

mode = 'silent';
const started = Date.now();
await assert.rejects(reads.search(), /no answer in time/);
assert.ok(Date.now() - started < 20_000, 'a silent relay ends within the limit');

server.closeAllConnections();
await new Promise((r) => server.close(r));
await failsWith(/the request failed/);

console.log('failed reads: ok');
