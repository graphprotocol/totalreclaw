/**
 * The check after pin / unpin / retype / set_scope (is the new fact indexed?)
 * reads through the relay, which refuses a read without the credential. Without
 * it every such change waits the whole 30 seconds and is reported as `partial`.
 *
 * Run with: npx tsx memory/readback-auth.test.ts
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TOTALRECLAW_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-readback-'));

const { runCurationOp } = await import('./curation-op.js');
const { buildCurationDeps } = await import('../cli/tr-cli.js');

const AUTH = 'ab'.repeat(32);
const ID = '11111111-2222-4333-8444-555555555555';

// `tr` hands its credential to the operations.
const cli = buildCurationDeps({ walletAddress: '0x' + '11'.repeat(20), authKeyHex: AUTH } as never);
assert.equal(cli.authKeyHex, AUTH);
console.log('ok - tr passes the credential on');

// The agent tools build theirs inside the plugin's registration.
const index = fs.readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
assert.match(index, /buildDeps: \(\): PinOpDeps => \{[\s\S]{0,200}authKeyHex: authKeyHex \?\? undefined,/);
console.log('ok - the agent tools pass the credential on');

for (const args of [
  { op: 'pin', status: undefined },
  { op: 'unpin', status: 'p' },
  { op: 'retype', newType: 'preference' },
  { op: 'set_scope', newScope: 'work' },
] as const) {
  const blob = JSON.stringify({ t: 'The user likes tea', c: 'fact', cf: 0.9, i: 8, sa: 'x', ea: '2026-01-01T00:00:00.000Z', ...('status' in args && args.status ? { st: args.status } : {}) });
  const sent: (string | undefined)[] = [];
  const result = await runCurationOp(
    {
      op: args.op,
      factId: ID,
      ...('newType' in args ? { newType: args.newType } : {}),
      ...('newScope' in args ? { newScope: args.newScope } : {}),
    },
    {
      owner: '0x' + '11'.repeat(20),
      authKeyHex: AUTH,
      sourceAgent: 'test',
      fetchFactById: async () => ({
        id: ID,
        encryptedBlob: Buffer.from(blob).toString('hex'),
        encryptedEmbedding: null,
        decayScore: '0.8',
        timestamp: '1700000000',
        createdAt: '1741305600',
        isActive: true,
      }),
      decryptBlob: (hex) => Buffer.from(hex.replace(/^0x/, ''), 'hex').toString('utf8'),
      encryptBlob: (plain) => Buffer.from(plain).toString('hex'),
      submitBatch: async () => ({ txHash: '0x' + 'a'.repeat(64), success: true }),
      fingerprint: () => 'f'.repeat(64),
      generateIndices: async () => ({ blindIndices: [] }),
    },
    {
      pollIntervalMs: 0,
      timeoutMs: 100,
      poster: async (_url, body, headers) => {
        sent.push(headers.Authorization);
        const v = JSON.parse(body).variables as { ids: string[]; owner: string };
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: { facts: [{ id: v.ids[0], owner: v.owner, isActive: true }] } }),
        };
      },
    },
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(sent, [`Bearer ${AUTH}`], args.op);
  console.log(`ok - ${args.op}: the read-back carries the credential`);
}

console.log('ALL TESTS PASSED');
process.exit(0);
