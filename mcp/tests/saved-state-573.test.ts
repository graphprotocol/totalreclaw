/**
 * internal#573: what an older version saved on disk is read by this one, and
 * nothing made from it is sent with old tags or an old fingerprint.
 *
 * The MCP server saves no prepared payload, tag or fingerprint. The one saved
 * thing that changes what is sent is the list of forgotten facts. The fixture
 * was written by the published @totalreclaw/mcp-server 3.9.0, under the public
 * fixture keys.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SharedForgottenList } from '../src/forget/ledger';
import type { GuardCore } from '../src/forget/guard';
import { prepareSummary } from '../src/forget/write-path';
import { decrypt, encrypt } from '../src/subgraph/crypto';
import { buildV1ClaimBlob } from '../src/claims-helper';
import { encryptionKey, fx, makeFixtureTagger } from './helpers/keyed-fixture';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');

const OWNER = '0x' + '11'.repeat(20);
const FORGOTTEN = 'User wants to get a scuba diving certification';
const KEPT = 'They booked a dentist visit.';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-saved-'));
  const saved = fs.readFileSync(path.join(__dirname, 'fixtures', 'forget-ledger-saved-by-3.9.0.b64'), 'utf8');
  fs.writeFileSync(path.join(dir, `forget-ledger-${OWNER}.sealed`), Buffer.from(saved, 'base64'), { mode: 0o600 });
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('a forgotten list saved by 3.9.0 is read, holds no tag, and the next write is keyed', async () => {
  const list = new SharedForgottenList(dir, OWNER, encryptionKey, () => core as never);
  const entries = list.entries();
  expect(entries.map((e) => e.id)).toEqual(['saved-1']);
  expect(Object.keys(entries[0]).filter((k) => /tag|ind|fp|finger|payload/i.test(k))).toEqual([]);

  const tagger = makeFixtureTagger();
  const prepared = await prepareSummary({
    core: core as unknown as GuardCore,
    list,
    owner: OWNER,
    embed: async () => fx.lsh.embedding,
    tags: (text, embedding) => tagger.factTags(text, embedding),
    fingerprint: (text) => tagger.contentFp(text),
    encryptBlob: (p) => Buffer.from(encrypt(p, encryptionKey), 'base64').toString('hex'),
    encryptEmbedding: () => 'ZQ==',
    newId: () => 'new-1',
    decayScore: 1,
  }, buildV1ClaimBlob({ text: `${FORGOTTEN}. ${KEPT}`, type: 'summary', source: 'derived' }));

  // The saved entry still applies.
  expect(prepared!.text).toBe(KEPT);
  const blob = decrypt(Buffer.from(prepared!.payload.encryptedBlob, 'hex').toString('base64'), encryptionKey);
  expect(blob).not.toContain('scuba');
  // Tags and fingerprint are made now, from the cleaned text, under the key.
  expect(prepared!.payload.blindIndices).toEqual(tagger.factTags(KEPT, fx.lsh.embedding));
  expect(prepared!.payload.contentFp).toBe(tagger.contentFp(KEPT));
});
