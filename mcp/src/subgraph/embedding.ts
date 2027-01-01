/**
 * TotalReclaw MCP - Local Embedding via @huggingface/transformers
 *
 * Uses onnx-community/harrier-oss-v1-270m-ONNX to generate 640-dimensional
 * text embeddings locally. No API key needed, no data leaves the machine.
 *
 * Model details:
 *   - Quantized (q4) ONNX model: about 230MB download on first use
 *   - Cached in ~/.cache/huggingface/ after first download
 *   - Lazy initialization: first call ~5-10s (model load), subsequent ~100ms
 *   - Output: 640-dimensional L2-normalized embedding vector
 *   - Pre-pooled sentence_embedding output (no manual pooling needed)
 *
 * Dependencies: @huggingface/transformers
 */

// Before the library below: see the module.
import '../ort-usage-reports.js';
// @ts-ignore - @huggingface/transformers types may not be perfect
import { AutoTokenizer, AutoModel, env } from '@huggingface/transformers';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Harrier-OSS-v1-270M ONNX model (q4 quantized). */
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

/** Fixed output dimensionality. */
const EMBEDDING_DIM = 640;

/** Lazily initialized model and tokenizer. */
let tokenizer: any = null;
let model: any = null;

/**
 * Generate a 640-dimensional embedding vector for the given text.
 *
 * On first call, downloads and loads the ONNX model (about 230MB, cached).
 * Subsequent calls reuse the loaded model and run in ~100ms.
 *
 * @param text - The text to embed.
 * @param options - Optional settings (isQuery accepted for compatibility but unused).
 * @returns 640-dimensional L2-normalized embedding as a number array.
 */
export async function generateEmbedding(
  text: string,
  options?: { isQuery?: boolean },
): Promise<number[]> {
  if (!model) {
    console.error('[TotalReclaw] Downloading embedding model (about 230MB, first run only)...');
    pinModelDownloads(env);
    try {
      tokenizer = await AutoTokenizer.from_pretrained(MODEL_ID);
      await downloadModelFileFirst(AutoModel, env);
      model = await AutoModel.from_pretrained(MODEL_ID, { dtype: 'q4' });
    } catch (error) {
      // The cause can hold a local path: it goes to the log, not into the answer.
      console.error('[TotalReclaw] The embedding model did not load:', error);
      throw new Error('the search model (about 230 MB, first use only) could not be downloaded or loaded', { cause: error });
    }
    console.error('[TotalReclaw] Embedding model ready.');
  }

  const inputs = await tokenizer(text, { return_tensors: 'pt', padding: true });
  const output = await model(inputs);
  return Array.from(output.sentence_embedding.data as Float32Array);
}

/**
 * Get the embedding vector dimensionality.
 *
 * Always returns 640 (fixed for Harrier-OSS-v1-270M).
 * This is needed by downstream code (e.g. LSH hasher) to know the vector
 * size without calling the embedding model.
 */
export function getEmbeddingDims(): number {
  return EMBEDDING_DIM;
}
