// scanner-sim: allow — test only, excluded from the npm tarball.
/**
 * A stored search vector reads in both forms (this plugin writes hex, MCP and
 * Hermes write base64), and a rewrite of a memory keeps the stored vector.
 *
 * Run: npx tsx embedding/vector-forms.test.ts
 */
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

const { decodeEmbeddingFromHex, vectorForRewrite } = await import('./embedding-codec.js');

const shared = JSON.parse(
  readFileSync(new URL('../../../tests/parity/fixtures/search-vector-forms-v1.json', import.meta.url), 'utf8'),
);
const key = Buffer.from(shared.key_hex, 'hex');
const vector = Array.from({ length: shared.dims }, (_, i) => ((i % 7) - 3) / 8);
assert.deepEqual(decodeEmbeddingFromHex(shared.hex, key), vector);
assert.deepEqual(decodeEmbeddingFromHex(shared.base64, key), vector);

const noModel = async (): Promise<number[]> => { throw new Error('no model'); };
const model = async () => vector.map(() => 0.5);
const seal = () => 'sealed';
for (const stored of [shared.hex, shared.base64]) {
  // Kept as it is, with or without the model.
  for (const embed of [noModel, model]) {
    assert.deepEqual(await vectorForRewrite(stored, key, shared.dims, embed, seal), { embedding: vector, encryptedEmbedding: stored });
  }
}
// No stored vector: a new one, or none without the model.
assert.equal((await vectorForRewrite(null, key, shared.dims, model, seal))?.encryptedEmbedding, 'sealed');
assert.equal(await vectorForRewrite(undefined, key, shared.dims, noModel, seal), null);
// A stored vector that cannot be read, or of another size: replaced, else nothing may be written.
for (const [stored, dims] of [['00ff', shared.dims], [shared.hex, 1024]] as const) {
  assert.equal((await vectorForRewrite(stored, key, dims, model, seal))?.encryptedEmbedding, 'sealed');
  await assert.rejects(vectorForRewrite(stored, key, dims, noModel, seal), /search vector cannot be read/);
}

// Both search paths send one sorted tag list, as every client does.
const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
assert.equal(index.match(/const allTrapdoors = searchTags\(/g)?.length, 2);
console.log('# vector forms: ok');
