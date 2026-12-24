/**
 * Model files that an earlier release cached without a commit are moved, once,
 * to where the pinned commit is looked for, so they are not downloaded again.
 * Only files with the known content are moved.
 */
import fs from 'node:fs';
import path from 'node:path';
import { streamSha256 } from './embedder-network.js';

/** SHA-256 of the model's files at the pinned commit. */
export const MODEL_FILE_SHA256: Readonly<Record<string, string>> = {
  'config.json': '5366f9919a82aaeceb6707bf218c5769f414d60f5dbaf781fa07e5465487fd7c',
  'tokenizer.json': 'ec95be298bea26f90370854faa650744c9fb0a04ca5e5ff95dd3913393ac5e45',
  'tokenizer_config.json': '135405f3479eaebc473e2e78593f2195c7598948a215ee748758def426b30f59',
  'onnx/model_q4.onnx': '228dca2603b907d673dd99cf89c309c0ca68baeed127416a5e027a48e62b0f49',
  'onnx/model_q4.onnx_data': 'b5a15487360f5341659480ae4b5ad60028d5f865bd329196ec8d5708bbed3118',
};

export async function moveOldModelFiles(
  cacheDir: string,
  repo: string,
  revision: string,
  hashes: Readonly<Record<string, string>> = MODEL_FILE_SHA256,
): Promise<void> {
  for (const [name, hash] of Object.entries(hashes)) {
    const from = path.join(cacheDir, repo, name);
    const to = path.join(cacheDir, repo, revision, name);
    try {
      if (fs.existsSync(to) || !fs.existsSync(from) || (await streamSha256(from)) !== hash) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.renameSync(from, to);
    } catch {
      // The pinned file is then downloaded.
    }
  }
}
