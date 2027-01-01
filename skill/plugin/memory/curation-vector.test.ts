// scanner-sim: allow — test only, excluded from the npm tarball.
/**
 * A rewrite without the search model keeps the stored vector and makes the 20
 * similarity tags from it (the wiring of the `tr` curation commands).
 *
 * Run: npx tsx memory/curation-vector.test.ts
 */
import { strict as assert } from 'node:assert';

const { buildCurationDeps } = await import('../cli/tr-cli.js');
const { deriveKeys, deriveLshSeed, encrypt } = await import('../crypto/vault-crypto.js');
const { LSHHasher } = await import('../embedding/lsh.js');
const { encodeEmbeddingPayload } = await import('../embedding/embedding-codec.js');
const { getEmbeddingDims } = await import('../embedding/embedding.js');

const phrase = `${'abandon '.repeat(11)}about`; // the public test phrase
const { encryptionKey, salt } = deriveKeys(phrase);
const lshSeed = deriveLshSeed(phrase, salt);
const dims = getEmbeddingDims();
const vector = Array.from({ length: dims }, (_, i) => ((i % 7) - 3) / 8);
const stored = Buffer.from(encrypt(encodeEmbeddingPayload(vector), encryptionKey), 'base64').toString('hex');

const deps = buildCurationDeps({ walletAddress: '0x' + '11'.repeat(20), encryptionKey, lshSeed } as never);
const made = await deps.generateIndices('User rows on the river', [], stored);
const buckets = new LSHHasher(lshSeed, dims).hash(vector);

assert.equal(buckets.length, 20);
assert.ok(buckets.every((b) => made.blindIndices.includes(b)));
assert.equal(made.encryptedEmbedding, stored);
console.log('# curation vector: ok');
