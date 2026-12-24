/**
 * ONNX Embedding Model
 *
 * Uses @huggingface/transformers to run Harrier-OSS-v1-270M for
 * text embeddings. Produces 640-dimensional normalized vectors suitable
 * for semantic search.
 *
 * Model details:
 *   - onnx-community/harrier-oss-v1-270m-ONNX (q4 quantized)
 *   - about 230MB download, cached in ~/.cache/huggingface/
 *   - 640-dimensional output vectors
 *   - Pre-pooled sentence_embedding output (no manual pooling needed)
 *   - Already L2-normalized
 *   - Lazy initialization: first call ~5-10s, subsequent ~100ms
 */

import { AutoTokenizer, AutoModel, env } from '@huggingface/transformers';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { TotalReclawError, TotalReclawErrorCode } from '../types';

/** Expected embedding dimension */
const EMBEDDING_DIM = 640;

/** Model ID on HuggingFace Hub */
const MODEL_ID = 'onnx-community/harrier-oss-v1-270m-ONNX';
/** The one commit of the model repo that is loaded; the same in every client (tests/parity). */
const MODEL_REVISION = 'd59c919d0159aea2c19ed7d04288fcdd048d0f9c';

/**
 * On a first load the model file is downloaded alone. transformers 4.3.2 awaits
 * the data file before the model file: when the model file fails in that time,
 * the rejection is unhandled and Node ends.
 */
async function downloadModelFileFirst(AutoModel: any, env: any): Promise<void> {
  if (!env?.cacheDir) return;
  const modelFile = join(env.cacheDir, MODEL_ID, 'onnx', 'model_q4.onnx');
  if (existsSync(modelFile)) return;
  try {
    // Without the data file: downloads the model file only.
    const session = await AutoModel.from_pretrained(MODEL_ID, { dtype: 'q4', use_external_data_format: false });
    await session.dispose?.();
  } catch (error) {
    // With the file there, only the missing data file was the problem.
    if (!existsSync(modelFile)) throw error;
  }
}

/**
 * Downloads of this model come from the pinned commit. Only the address is
 * changed: a `revision` option would move the cache, and transformers 4.x asks
 * for `tokenizer_config.json` without it, which fails offline.
 */
function pinModelDownloads(env: any): void {
  const download = env?.fetch;
  if (typeof download !== 'function' || download.pinned) return; // once
  const pinned = (url: unknown, init?: unknown) => {
    const asked = String(url);
    const ours = asked.startsWith(String(env.remoteHost).replace(/\/*$/, '/')) && asked.includes(`/${MODEL_ID}/resolve/main/`);
    return download(ours ? asked.replace('/resolve/main/', `/resolve/${MODEL_REVISION}/`) : url, init);
  };
  env.fetch = Object.assign(pinned, { pinned: true });
}

/**
 * Embedding model using @huggingface/transformers + ONNX Runtime
 */
export class EmbeddingModel {
  private tokenizer: any = null;
  private model: any = null;
  private isLoaded: boolean = false;

  /**
   * Load the ONNX model.
   *
   * Downloads the model on first use (about 230MB, q4). Subsequent calls
   * use the cached model from ~/.cache/huggingface/.
   *
   * @param _modelPath - Ignored (kept for backward compatibility). The model
   *   is always downloaded from HuggingFace Hub.
   */
  async load(_modelPath?: string): Promise<void> {
    try {
      console.error('[TotalReclaw] Downloading embedding model (about 230MB, first run only)...');
      pinModelDownloads(env);
      this.tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
      await downloadModelFileFirst(AutoModel, env);
      this.model = await AutoModel.from_pretrained(MODEL_ID, { dtype: 'q4' });
      console.error('[TotalReclaw] Embedding model ready.');
      this.isLoaded = true;
    } catch (error) {
      throw new TotalReclawError(
        TotalReclawErrorCode.MODEL_LOAD_FAILED,
        `Failed to load ONNX model: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /**
   * Check if the model is loaded
   */
  isReady(): boolean {
    return this.isLoaded && this.model !== null;
  }

  /**
   * Get the embedding dimension
   */
  getDimension(): number {
    return EMBEDDING_DIM;
  }

  /**
   * Embed a single text
   *
   * @param text - Text to embed
   * @param options - Options. isQuery is accepted for forward compatibility but
   *                  does not change behavior (Harrier needs no instruction prefix).
   * @returns 640-dimensional normalized embedding vector
   */
  async embed(text: string, options?: { isQuery?: boolean }): Promise<number[]> {
    if (!this.isReady()) {
      throw new TotalReclawError(
        TotalReclawErrorCode.EMBEDDING_FAILED,
        'Model not loaded. Call load() first.'
      );
    }

    try {
      const inputs = await this.tokenizer(text, { return_tensors: 'pt', padding: true });
      const output = await this.model(inputs);
      return Array.from(output.sentence_embedding.data as Float32Array);
    } catch (error) {
      throw new TotalReclawError(
        TotalReclawErrorCode.EMBEDDING_FAILED,
        `Embedding failed: ${error instanceof Error ? error.message : 'Unknown error'}`
      );
    }
  }

  /**
   * Embed multiple texts in batch
   *
   * @param texts - Texts to embed
   * @returns Array of 640-dimensional embedding vectors
   */
  async embedBatch(texts: string[]): Promise<number[][]> {
    const embeddings: number[][] = [];
    for (const text of texts) {
      const embedding = await this.embed(text);
      embeddings.push(embedding);
    }
    return embeddings;
  }

  /**
   * Dispose of the model resources
   */
  async dispose(): Promise<void> {
    this.tokenizer = null;
    this.model = null;
    this.isLoaded = false;
  }
}

/**
 * Create a dummy embedding for testing
 *
 * Useful when ONNX model is not available.
 *
 * @param seed - Seed for reproducible random embeddings
 * @returns Random embedding with current model dimensions
 */
export function createDummyEmbedding(seed?: number): number[] {
  const dim = EMBEDDING_DIM;
  const embedding: number[] = [];
  let s = seed ?? Date.now();

  // Simple seeded random
  const random = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };

  // Generate random values
  for (let i = 0; i < dim; i++) {
    // Gaussian distribution via Box-Muller
    const u1 = random();
    const u2 = random();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    embedding.push(z);
  }

  // Normalize
  let norm = 0;
  for (const val of embedding) {
    norm += val * val;
  }
  norm = Math.sqrt(norm);

  return embedding.map((val) => val / norm);
}

/**
 * Create deterministic embedding from text hash
 *
 * This creates a consistent (but not semantically meaningful) embedding
 * based on the text content. Useful for testing without loading the model.
 *
 * @param text - Text to create embedding for
 * @returns Deterministic embedding with current model dimensions
 */
export function createHashBasedEmbedding(text: string): number[] {
  const crypto = require('crypto');
  const embedding: number[] = [];

  // Generate embedding dimensions from text hash
  for (let i = 0; i < EMBEDDING_DIM; i++) {
    const hash = crypto
      .createHash('sha256')
      .update(`${text}:${i}`)
      .digest();
    // Convert first 4 bytes to float in range [-1, 1]
    const value = hash.readInt32LE(0) / 2147483648.0;
    embedding.push(value);
  }

  // Normalize
  let norm = 0;
  for (const val of embedding) {
    norm += val * val;
  }
  norm = Math.sqrt(norm);

  return embedding.map((val) => val / norm);
}
