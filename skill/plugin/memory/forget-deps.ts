/** What `memory_forget` and `tr forget` hand to the forget operation (#934). */

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { ForgetOpDeps } from './forget-op.js';
import { decrypt, generateBlindIndices, generateContentFingerprint } from '../crypto/vault-crypto.js';
import { decodeEmbeddingUniversal, encodeEmbeddingPayload } from '../embedding/embedding-codec.js';
import { generateEmbedding } from '../embedding/embedding.js';
import { cosineSimilarity } from '../embedding/reranker.js';
import { computeEntityTrapdoors } from '../extraction/claims-helper.js';
import { decryptFromHex, encryptToHex } from '../runtime/format-helpers.js';
import { lookupForgetTarget, readForgetPage } from '../subgraph/forget-read.js';
import { encodeFactProtobuf, getSubgraphConfig, submitFactBatchOnChain } from '../subgraph/subgraph-store.js';
import { markUserOpSent } from '../forget/submit-outcome.js';
import type { SweepCore } from '../forget/sweep.js';
import type { SharedForgottenList } from '../forget/ledger.js';

const requireWasm = createRequire(import.meta.url);

export interface ForgetAccount {
  /** Smart Account address. */
  owner: string;
  authKeyHex: string;
  encryptionKey: Buffer;
  dedupKey: Buffer;
  lshHash(embedding: number[]): string[];
  /** The saved forgotten list; without it the list lasts as long as the process. */
  list?: SharedForgottenList;
  log?(line: string): void;
}

/**
 * A removal and what replaces it must not land by halves: one UserOp, never
 * split (#934).
 */
export async function submitAsOne(
  payloads: Buffer[], config: Parameters<typeof submitFactBatchOnChain>[1], beforeSend?: () => void,
): ReturnType<typeof submitFactBatchOnChain> {
  const result = await submitFactBatchOnChain(payloads, config, { atomic: true, beforeSend });
  // No receipt is not a revert: the operation may still land.
  if (!result.success && !result.txHash) throw markUserOpSent(new Error('no receipt for the UserOp'));
  return result;
}

export function buildForgetDeps(a: ForgetAccount): ForgetOpDeps {
  return {
    owner: a.owner,
    core: requireWasm('@totalreclaw/core') as SweepCore,
    crypto: {
      decryptBlob: (hex) => decryptFromHex(hex, a.encryptionKey),
      // The plugin writes hex; the MCP server writes base64.
      decryptEmbedding: (enc) =>
        decodeEmbeddingUniversal(
          /^(0x)?[0-9a-f]+$/i.test(enc) ? decryptFromHex(enc, a.encryptionKey) : decrypt(enc, a.encryptionKey),
        ),
      encryptBlob: (plaintext) => encryptToHex(plaintext, a.encryptionKey),
      encryptEmbedding: (embedding) => encryptToHex(encodeEmbeddingPayload(embedding), a.encryptionKey),
      embed: (text) => generateEmbedding(text),
      // This plugin's tags; its own port to keyed tags replaces them.
      tags: (text, embedding, entityNames) => [
        ...generateBlindIndices(text),
        ...(embedding ? a.lshHash(embedding) : []),
        ...computeEntityTrapdoors(entityNames.map((name) => ({ name, type: 'concept' as const }))),
      ],
      fingerprint: (text) => generateContentFingerprint(text, a.dedupKey),
      cosine: cosineSimilarity,
      newId: randomUUID,
    },
    readPage: (after, size) => readForgetPage(a.owner, a.authKeyHex, after, size),
    lookup: (id) => lookupForgetTarget(a.owner, a.authKeyHex, id),
    submit: (payloads) => submitAsOne(
      payloads.map(encodeFactProtobuf),
      { ...getSubgraphConfig(), authKeyHex: a.authKeyHex, walletAddress: a.owner },
    ),
    isQuotaError: (err) => /HTTP 403\b|quota/i.test(err instanceof Error ? err.message : String(err)),
    log: a.log,
    list: a.list,
    listSaved: () => !a.list || (a.list.flush() && !a.list.blockedNow),
    listPartly: () => a.list?.unreadable ?? false,
    listDropped: () => a.list?.dropped ?? 0,
  };
}
