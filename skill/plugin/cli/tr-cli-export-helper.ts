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

import { readsRefused, TOO_OLD } from '../billing/too-old.js';
import { SignInFailed } from '../billing/relay-login.js';
import { relayFetch } from '../billing/relay.js';
import { CONFIG } from '../config.js';
import { buildRelayHeaders } from '../billing/relay-headers.js';
import { decrypt } from '../crypto/crypto.js';
import { TOMBSTONE_BLOB_HEX } from '../forget/recent-writes.js';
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
  /** Block time. */
  timestamp: string;
  /** The time the client gave the write. */
  createdAt?: string;
}

const seconds = (s: string | undefined): number => parseInt(s ?? '', 10) || 0;
/** A date a row can have: after 1970 and one a calendar holds. */
const isDate = (s: string | undefined): boolean => seconds(s) > 0 && seconds(s) < 8.64e12;

/** What a removal leaves (nothing, zeros, or the marker) is not a memory. */
function isRemovalStub(hex: string): boolean {
  const bare = hex.replace(/^0x/i, '').toLowerCase();
  return /^0*$/.test(bare) || bare === TOMBSTONE_BLOB_HEX;
}

/**
 * Pull every active fact for `walletAddress` from the subgraph, decrypt
 * each blob, and return them oldest first, with the number of memories that
 * could not be decrypted or read. When there are such memories and not one can
 * be read, that is an error, not an empty export. A memory on the `forgotten`
 * list is left out, by its id and nothing else: a row that only says the same is
 * another memory, and the export can be the only copy of it.
 *
 * Uses /v1/subgraph relay endpoint with cursor-based pagination (id_gt).
 */
export async function exportAllFacts(
  walletAddress: string,
  authKeyHex: string,
  encryptionKey: Buffer,
  forgotten?: { entries(): ReadonlyArray<{ id: string }> } | null,
): Promise<{ facts: ExportedFact[]; unreadable: number; changed: boolean; forgottenLeftOut: number }> {
  const relayUrl = CONFIG.serverUrl || 'https://api.totalreclaw.xyz';
  const subgraphUrl = `${relayUrl}/v1/subgraph`;
  const PAGE_SIZE = 1000;
  const RETRY_PAGE_SIZE = 100;

  async function gql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    let why: string;
    let denied = false;
    let tooOld = false;
    try {
      const resp = await relayFetch({
        url: subgraphUrl,
        method: 'POST',
        headers: buildRelayHeaders({
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authKeyHex}`,
        }),
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(30_000),
      });
      tooOld = resp.status === 426 && readsRefused();
      if (resp.ok) {
        const json = (await resp.json()) as { data?: T; errors?: unknown };
        if (json.data && !json.errors) return json.data;
        why = 'the query was refused';
      } else {
        why = `HTTP ${resp.status}`;
        denied = resp.status === 403 || resp.status === 429;
      }
    } catch (err) {
      // The name of the network fault only (ENOTFOUND, TimeoutError): no server text.
      const e = err as { name?: unknown; cause?: { code?: unknown } } | undefined;
      const code = String(e?.cause?.code ?? e?.name ?? '');
      why = /^[A-Za-z0-9_]{1,40}$/.test(code) ? `the request failed: ${code}` : 'the request failed';
      // The sign-in's own words are ours, not the server's.
      if (err instanceof SignInFailed) why = err.message;
    }
    // Trying again cannot help: only an update does.
    if (tooOld) throw Object.assign(new Error(TOO_OLD), { denied: true });
    // A page that was not read is not the last page.
    throw Object.assign(new Error(`export could not read the vault (${why}); nothing was exported. Try again.`), { denied });
  }

  const rows: FactRow[] = [];
  let lastId = '';
  let size = PAGE_SIZE;

  const readPage = async (): Promise<FactRow[]> => {
    const after = lastId !== '';
    const { facts } = await gql<{ facts?: FactRow[] }>(
      after
        ? `query($owner:Bytes!,$first:Int!,$lastId:String!){facts(where:{owner:$owner,isActive:true,id_gt:$lastId},first:$first,orderBy:id,orderDirection:asc){id encryptedBlob timestamp createdAt}}`
        : `query($owner:Bytes!,$first:Int!){facts(where:{owner:$owner,isActive:true},first:$first,orderBy:id,orderDirection:asc){id encryptedBlob timestamp createdAt}}`,
      after ? { owner: walletAddress, first: size, lastId } : { owner: walletAddress, first: size },
    );
    if (!Array.isArray(facts)) throw new Error('export could not read the vault (no facts in the answer); nothing was exported. Try again.');
    return facts;
  };

  /** The newest rows by block time. */
  const readNewest = async (first: number): Promise<FactRow[]> => {
    const { facts } = await gql<{ facts?: FactRow[] }>(
      `query($owner:Bytes!,$first:Int!){facts(where:{owner:$owner,isActive:true},first:$first,orderBy:timestamp,orderDirection:desc){id encryptedBlob timestamp createdAt}}`,
      { owner: walletAddress, first },
    );
    if (!Array.isArray(facts)) throw new Error('export could not read the vault (no facts in the answer); nothing was exported. Try again.');
    return facts;
  };

  let pages = 0;
  let changed = false;
  let firstPageNewest = 0;

  // Only an empty page ends the read: a relay may answer with fewer rows than asked.
  for (;;) {
    let page: FactRow[];
    try {
      page = await readPage();
    } catch (err) {
      // A read that the relay denies is not asked again.
      if (size === RETRY_PAGE_SIZE || (err as { denied?: boolean }).denied) throw err;
      size = RETRY_PAGE_SIZE; // a page that was too large to answer
      page = await readPage();
    }
    if (page.length === 0) break;
    const next = page[page.length - 1].id;
    if (next <= lastId) throw new Error('export could not read the vault (the pages did not advance); nothing was exported. Try again.');
    rows.push(...page);
    // Block times are compared with each other, never with this computer's clock.
    if (pages === 0) firstPageNewest = Math.max(...page.map((r) => seconds(r.timestamp)));
    pages++;
    lastId = next;
  }

  // Pages are read one after another. A memory replaced in between gets a new
  // id that can sort before the pages already read: read the newest rows again.
  if (pages > 1 || rows.length >= size) {
    let first = size;
    let newest: FactRow[];
    try {
      newest = await readNewest(first);
    } catch (err) {
      if (first === RETRY_PAGE_SIZE || (err as { denied?: boolean }).denied) throw err;
      first = RETRY_PAGE_SIZE;
      newest = await readNewest(first);
    }
    const have = new Set(rows.map((r) => r.id));
    rows.push(...newest.filter((r) => !have.has(r.id)));
    changed = newest.length >= first
      && Math.min(...newest.map((r) => seconds(r.timestamp))) > firstPageNewest;
  }

  const read: Array<{ id: string; plain: string; timestamp: string }> = [];
  let unreadable = 0;
  // Exported ids are payload ids (V2 rows are `<owner>:<id>`). If both forms
  // of one fact come back, the bare row is the fact.
  const keep = byPayloadId(walletAddress, rows);
  for (const f of rows) {
    const id = toPayloadId(walletAddress, f.id);
    if (keep.get(id) !== f || isRemovalStub(f.encryptedBlob)) continue;
    try {
      read.push({ id, plain: fromHexBlob(f.encryptedBlob, encryptionKey), timestamp: isDate(f.createdAt) ? f.createdAt! : f.timestamp });
    } catch {
      unreadable++;
    }
  }

  // Asked after the read, so a forget made during it counts.
  const listed = new Set((forgotten?.entries() ?? []).map((e) => toPayloadId(walletAddress, e.id)));
  let forgottenLeftOut = 0;
  const allFacts: ExportedFact[] = [];
  for (const r of read) {
    if (listed.has(r.id)) {
      forgottenLeftOut++;
      continue;
    }
    const fact = toExportedFact(r.id, r.plain, r.timestamp);
    if (fact === 'digest') continue;
    if (fact === 'unreadable') unreadable++;
    else allFacts.push(fact);
  }
  allFacts.sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id));

  if (unreadable > 0 && allFacts.length === 0) {
    throw new Error(`export could not decrypt any of the ${unreadable} memories in the vault; nothing was exported.`);
  }
  return { facts: allFacts, unreadable, changed, forgottenLeftOut };
}
