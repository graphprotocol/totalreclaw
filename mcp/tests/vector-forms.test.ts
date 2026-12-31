/** A stored search vector reads in both forms, and a rewrite of a memory keeps it. */
import fs from 'fs';
import path from 'path';
import { decrypt } from '../src/subgraph/crypto';
import { openVector, vectorForRewrite } from '../src/embedding-codec';

const shared = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/search-vector-forms-v1.json'), 'utf8'),
);
const key = Buffer.from(shared.key_hex, 'hex');
const vector = Array.from({ length: shared.dims }, (_, i) => ((i % 7) - 3) / 8);
const open = (enc: string) => openVector(enc, (b64) => decrypt(b64, key));
const noModel = async (): Promise<number[]> => { throw new Error('no model'); };
const model = async () => vector.map(() => 0.5);
const seal = () => 'sealed';

describe('stored search vector', () => {
  it('reads both forms', () => {
    expect(open(shared.base64)).toEqual(vector);
    expect(open(shared.hex)).toEqual(vector);
  });

  it('is kept as it is by a rewrite, with or without the model', async () => {
    for (const stored of [shared.hex, shared.base64]) {
      for (const embed of [noModel, model]) {
        expect(await vectorForRewrite(stored, open, shared.dims, embed, seal)).toEqual({ embedding: vector, encryptedEmbedding: stored });
      }
    }
  });

  it('is made again when it cannot be read, and without the model nothing may be written', async () => {
    expect((await vectorForRewrite(null, open, shared.dims, model, seal))?.encryptedEmbedding).toBe('sealed');
    expect(await vectorForRewrite(undefined, open, shared.dims, noModel, seal)).toBeNull();
    for (const [stored, dims] of [['00ff', shared.dims], [shared.hex, 1024]] as const) {
      expect((await vectorForRewrite(stored, open, dims, model, seal))?.encryptedEmbedding).toBe('sealed');
      await expect(vectorForRewrite(stored, open, dims, noModel, seal)).rejects.toThrow('search vector cannot be read');
    }
  });
});
