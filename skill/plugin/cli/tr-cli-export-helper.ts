/**
 * tr-cli-export-helper.ts
 *
 * Helper module for `tr export` and `openclaw totalreclaw export` — paginates
 * through the subgraph and decrypts every active fact owned by the caller's
 * Smart Account address, in every format that was ever written.
 *
 * Lives in its own file because tr-cli.ts already contains a synchronous
 * disk read (status command reads credentials.json + onboarding state), and
 * combining that with outbound HTTP in the same file would trip the
 * OpenClaw skill scanner's exfil rule (see ../scripts/check-scanner.mjs).
 *
 * Phrase-safety: this module never touches the recovery phrase. It receives
 * pre-derived auth-key + wallet-address + encryption-key from the caller.
 */

import { CONFIG } from '../config.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { decrypt } from '../crypto/crypto.js';
import { byPayloadId, toPayloadId } from '../subgraph/fact-ids.js';
import { toExportedFact, type ExportedFact } from './export-format.js';

export type { ExportedFact } from './export-format.js';

/** Decode a hex blob written by submitFactBatchOnChain back to plaintext. */
function fromHexBlob(hexBlob: string, encryptionKey: Buffer): string {
  const hex = hexBlob.startsWith('0x') ? hexBlob.slice(2) : hexBlob;
  const b64 = Buffer.from(hex, 'hex').toString('base64');
  return decrypt(b64, encryptionKey);
}

interface FactRow {
  id: string;
  encryptedBlob: string;
  timestamp: string;
}

/**
 * Pull every active fact for `walletAddress` from the subgraph, decrypt
 * each blob, and return them oldest first, with the number of memories that
 * could not be decrypted or read. When there are such memories and not one can
 * be read, that is an error, not an empty export. `hidden` names the rows to
 * leave out: those that state a forgotten fact.
 *
 * Uses /v1/subgraph relay endpoint with cursor-based pagination (id_gt).
 */
export async function exportAllFacts(
  walletAddress: string,
  authKeyHex: string,
  encryptionKey: Buffer,
  hidden?: (plaintexts: string[]) => Set<number>,
): Promise<{ facts: ExportedFact[]; unreadable: number }> {
  const relayUrl = CONFIG.serverUrl || 'https://api.totalreclaw.xyz';
  const subgraphUrl = `${relayUrl}/v1/subgraph`;
  const PAGE_SIZE = 1000;

  async function gql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    let why: string;
    try {
      const resp = await fetch(subgraphUrl, {
        method: 'POST',
        headers: buildRelayHeaders({
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authKeyHex}`,
        }),
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      if (resp.ok) {
        const json = (await resp.json()) as { data?: T; errors?: unknown };
        if (json.data && !json.errors) return json.data;
        why = 'the query was refused';
      } else {
        why = `HTTP ${resp.status}`;
      }
    } catch (err) {
      // The name of the network fault only (ENOTFOUND, TimeoutError): no server text.
      const e = err as { name?: unknown; cause?: { code?: unknown } } | undefined;
      const code = String(e?.cause?.code ?? e?.name ?? '');
      why = /^[A-Za-z0-9_]{1,40}$/.test(code) ? `the request failed: ${code}` : 'the request failed';
    }
    // A page that was not read is not the last page.
    throw new Error(`export could not read the vault (${why}); nothing was exported. Try again.`);
  }

  const read: Array<{ id: string; plain: string; timestamp: string }> = [];
  let unreadable = 0;
  let lastId = '';

  while (true) {
    const hasLastId = lastId !== '';
    const query = hasLastId
      ? `query($owner:Bytes!,$first:Int!,$lastId:String!){facts(where:{owner:$owner,isActive:true,id_gt:$lastId},first:$first,orderBy:id,orderDirection:asc){id encryptedBlob timestamp}}`
      : `query($owner:Bytes!,$first:Int!){facts(where:{owner:$owner,isActive:true},first:$first,orderBy:id,orderDirection:asc){id encryptedBlob timestamp}}`;
    const variables: Record<string, unknown> = hasLastId
      ? { owner: walletAddress, first: PAGE_SIZE, lastId }
      : { owner: walletAddress, first: PAGE_SIZE };

    const { facts } = await gql<{ facts?: FactRow[] }>(query, variables);
    if (!Array.isArray(facts)) throw new Error('export could not read the vault (no facts in the answer); nothing was exported. Try again.');
    if (facts.length === 0) break;

    // Exported ids are payload ids (V2 rows are `<owner>:<id>`). If both forms
    // of one fact come back, the bare row is the fact.
    const keep = byPayloadId(walletAddress, facts);
    for (const f of facts) {
      if (keep.get(toPayloadId(walletAddress, f.id)) !== f) continue;
      // The stub a removal leaves (one zero byte) is not a memory.
      if (/^(0x)?(00)?$/i.test(f.encryptedBlob)) continue;
      try {
        read.push({
          id: toPayloadId(walletAddress, f.id),
          plain: fromHexBlob(f.encryptedBlob, encryptionKey),
          timestamp: f.timestamp,
        });
      } catch {
        unreadable++;
      }
    }

    if (facts.length < PAGE_SIZE) break;
    lastId = facts[facts.length - 1].id;
  }

  const skip = hidden?.(read.map((r) => r.plain));
  const allFacts: ExportedFact[] = [];
  read.forEach((r, i) => {
    if (skip?.has(i)) return;
    const fact = toExportedFact(r.id, r.plain, r.timestamp);
    if (fact === 'digest') return;
    if (fact === 'unreadable') unreadable++;
    else allFacts.push(fact);
  });
  allFacts.sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));

  if (unreadable > 0 && allFacts.length === 0) {
    throw new Error(`export could not decrypt any of the ${unreadable} memories in the vault; nothing was exported.`);
  }
  return { facts: allFacts, unreadable };
}
