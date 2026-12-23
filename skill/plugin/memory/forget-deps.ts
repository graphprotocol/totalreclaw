/** What `memory_forget` and `tr forget` hand to the forget operation (#934). */

import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import type { ForgetOpDeps } from './forget-op.js';
import { decrypt, generateBlindIndices, generateContentFingerprint } from '../crypto/vault-crypto.js';
import { decodeEmbeddingUniversal, encodeEmbeddingPayload } from '../embedding/embedding-codec.js';
import { generateEmbedding } from '../embedding/embedding.js';
import { cosineSimilarity } from '../embedding/reranker.js';
import { decryptFromHex, encryptToHex } from '../runtime/format-helpers.js';
import { lookupForgetTarget, readForgetPage } from '../subgraph/forget-read.js';
import { encodeFactProtobuf, getSubgraphConfig, submitFactBatchOnChain } from '../subgraph/subgraph-store.js';
import type { SweepCore } from '../forget/sweep.js';
import type { SharedForgottenList } from './forget-ledger.js';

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
      lshHash: a.lshHash,
      wordIndices: generateBlindIndices,
      fingerprint: (text) => generateContentFingerprint(text, a.dedupKey),
      cosine: cosineSimilarity,
      newId: randomUUID,
    },
    readPage: (after) => readForgetPage(a.owner, a.authKeyHex, after),
    lookup: (id) => lookupForgetTarget(a.owner, a.authKeyHex, id),
    submit: (payloads) =>
      submitFactBatchOnChain(
        payloads.map(encodeFactProtobuf),
        { ...getSubgraphConfig(), authKeyHex: a.authKeyHex, walletAddress: a.owner },
        { atomic: true },
      ),
    isQuotaError: (err) => {
      const message = err instanceof Error ? err.message : String(err);
      return message.includes('403') || message.toLowerCase().includes('quota');
    },
    log: a.log,
    list: a.list,
    listSaved: () => !a.list || (a.list.flush() && !a.list.unreadable),
  };
}
