/**
 * TotalReclaw Plugin - Local Embedding via lazy GitHub-Releases bundle
 *
 * Generates text embeddings locally using an ONNX model. Preserves the
 * E2EE guarantee — embeddings are computed on the user's machine and
 * never leave it. The model itself, plus the heavy native dependencies
 * (`@huggingface/transformers`, `onnxruntime-node`), is fetched on
 * first use from a versioned GitHub Release tarball rather than shipped
 * inside the npm/ClawHub plugin tarball.
 *
 * Why lazy retrieval (rc.22):
 *   rc.21 OOM-killed the OpenClaw gateway during `openclaw plugins install`
 *   on a 3.7 GB Hetzner VPS — the heavy native deps required ~700 MB+
 *   peak install RAM, and a partial install left orphaned
 *   `~/.openclaw/extensions/.openclaw-install-stage-*` directories that
 *   the loader then auto-discovered on every boot, crashing the CLI.
 *   rc.22 splits the heavy bits out of the install path: the plugin
 *   tarball stays ~5-10 MB (ClawHub-friendly), the model + native deps
 *   are downloaded lazily when the user actually invokes a memory tool,
 *   and per-turn OOM is recoverable in a way install-time OOM is not.
 *
 * Locked to Harrier-OSS-v1-270M (640d, q4, about 230MB, pre-pooled). Changing
 * the embedding model breaks search across an existing vault, so the
 * `TOTALRECLAW_EMBEDDING_MODEL` user-facing env var was removed in v1.
 *
 * Forward-compat (rc.22): every claim is tagged with `embedding_model_id`
 * (see `getEmbeddingModelId()`) so a future distillation can be detected
 * and rescoped per claim without breaking the active vault.
 */

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { loadEmbedder } from './embedder-loader.js';
import { listLayouts, modelCacheDir, pruneLayouts, quickCacheProbe } from './embedder-cache.js';
import { retryingOnce } from './retry-once.js';
import { readPluginVersion } from '../fs-helpers.js';
import { switchOffEmbeddingUsageReports } from '../config.js';

// This module is the one way to the embedding library, which loads later.
switchOffEmbeddingUsageReports();

interface ModelConfig {
  /** Semantic model id surfaced to claims via `embedding_model_id`. */
  semanticId: string;
  /** Hugging Face / ONNX repo id used by the bundled `transformers` lib. */
  hfId: string;
  revision: string;
  dims: number;
  /** 'sentence_embedding' for models with pre-pooled output, 'mean' / 'last_token' for pipeline models. */
  pooling: string;
  size: string;
  /** ONNX quantization dtype. Must match an available variant in the HF repo. */
  dtype: string;
}

const HARRIER_MODEL: ModelConfig = {
  semanticId: 'harrier-oss-270m-q4',
  hfId: 'onnx-community/harrier-oss-v1-270m-ONNX',
  /** The one commit of the model repo that is loaded; the same in every client (tests/parity). */
  revision: 'd59c919d0159aea2c19ed7d04288fcdd048d0f9c',
  dims: 640,
  pooling: 'sentence_embedding',
  size: '~230MB',
  dtype: 'q4',
};

function getModelConfig(): ModelConfig {
  return HARRIER_MODEL;
}

/**
 * Configuration for the lazy embedder bundle.
 *
 * Set ONCE at plugin init via `configureEmbedder({ ... })` from index.ts.
 * Centralising the env resolution upstream keeps this module scanner-clean.
 */
export interface EmbedderRuntimeConfig {
  /** Top-level cache directory (e.g. `~/.totalreclaw/embedder/`). */
  cacheRoot: string;
  /** RC tag used to build the GitHub-Releases URL, e.g. `"3.3.1-rc.22"`. */
  rcTag: string;
  /** Override of the release's manifest hash (test injection). */
  manifestSha256?: string;
}

let runtimeConfig: EmbedderRuntimeConfig | null = null;

export function configureEmbedder(cfg: EmbedderRuntimeConfig): void {
  runtimeConfig = cfg;
}

/**
 * Default cache root. Used when `configureEmbedder()` was not called —
 * production code always calls it from index.ts; tests may rely on this
 * default.
 */
function defaultCacheRoot(): string {
  return path.join(os.homedir(), '.totalreclaw', 'embedder');
}

/** This package's own version: the release whose bundle belongs to it. '' when unreadable. */
function ownRcTag(): string {
  return readPluginVersion(path.dirname(fileURLToPath(import.meta.url))) ?? '';
}

function activeRuntimeConfig(): EmbedderRuntimeConfig {
  return runtimeConfig ?? { cacheRoot: defaultCacheRoot(), rcTag: ownRcTag() };
}

/** The start of the line in the log that says why the model did not load. */
export const LOAD_FAILED_PREFIX = '[TotalReclaw] embedding model not loaded:';
let loadFailed = false;
let loggedReason = '';

/** True after the model or its bundle did not load and until the model does (#1181). */
export function embeddingLoadFailed(): boolean {
  return loadFailed && !activeModel;
}

/** Logs a failure when its reason is not the one of the last line. */
function noteLoadFailure(error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  // LOAD_FAILED_PREFIX in full: the log allow list reads the line as it stands here.
  if (reason !== loggedReason) console.error(`[TotalReclaw] embedding model not loaded: ${reason}`);
  loggedReason = reason;
  loadFailed = true;
}

/** Set when an older release's bundle did not load: ask for the new one before the next try. */
let wantUpdate = false;
let updating: ReturnType<typeof loadEmbedder> | null = null;

/** This release's bundle, fetched beside an older one. One download at a time. */
function updateBundle(log?: (msg: string) => void): ReturnType<typeof loadEmbedder> {
  // Without the new one the next try uses the old one again: it may load by now.
  updating ??= loadEmbedder({ ...activeRuntimeConfig(), update: true, log })
    .finally(() => { updating = null; wantUpdate = false; });
  return updating;
}

/** The bundle on disk, downloaded first when there is none. One run for every caller. */
const fetchBundle = retryingOnce(async () => {
  try {
    return await (wantUpdate ? updateBundle() : loadEmbedder(activeRuntimeConfig()));
  } catch (error) {
    noteLoadFailure(error);
    throw error;
  }
});

/**
 * 3.3.3-rc.1 (issue #187 — ONNX decouple): prefetch the embedder bundle
 * WITHOUT loading the model into memory. Used to download the
 * ~700 MB tarball pre-pair so the user does not hit the network round-trip
 * mid-conversation. Idempotent — subsequent calls are cache-hit no-ops.
 *
 * Returns:
 *   - `'cache_hit'` if the bundle was already extracted + verified.
 *   - `'fetched'` if the bundle was downloaded this call.
 *   - `'outdated'` if this release's bundle could not be fetched and an older one serves.
 *   - throws on transport / extraction failure.
 *
 * Pre-flight is the caller's job (disk-space, network reachability) — this
 * function focuses on the cache-resolve + fetch-on-miss path so it can also
 * be reused as a fast cache-validation probe.
 */
export async function prefetchEmbedderBundle(opts?: { log?: (msg: string) => void }): Promise<'cache_hit' | 'fetched' | 'outdated'> {
  const loaded = await fetchBundle.background();
  if (!loaded.outdated) return loaded.wasFetched ? 'fetched' : 'cache_hit';
  // An older bundle serves this run; this release's one is fetched beside it.
  const updated = await updateBundle(opts?.log);
  if (updated.outdated) return 'outdated';
  return updated.wasFetched ? 'fetched' : 'cache_hit';
}

/** Lazily initialized state. */
let pipelineExtractor: any = null;
let autoTokenizer: any = null;
let autoModel: any = null;
let activeModel: ModelConfig | null = null;

/**
 * Thrown by `generateEmbedding` when an interactive *query* embedding is
 * requested but the embedder bundle isn't ready yet and loading it would
 * require a cold ~700 MB download (issue #507). The recall call sites
 * (`before_prompt_build` hook, recall tool) catch this and fall back to
 * word-only trapdoors, so the user's turn returns promptly instead of
 * blocking on the download. Distinct type so callers / tests can tell the
 * fast-fail path apart from a genuine transport/extraction failure.
 */
export class EmbedderNotReadyError extends Error {
  constructor(message = 'embedder bundle not ready — skipping cold load for query embedding') {
    super(message);
    this.name = 'EmbedderNotReadyError';
  }
}

/**
 * Cheap, synchronous, network-free probe: can we embed *right now* without
 * triggering a cold bundle download? True when the model is already loaded
 * in memory OR the bundle is present on disk (a `manifest.json` at the
 * version-root, which `loadEmbedder` writes only after a fully downloaded +
 * extracted + integrity-verified bundle). Reuses `quickCacheProbe`, which is
 * a pure filesystem read — it never reaches the network.
 */
export function isEmbedderReady(): boolean {
  if (activeModel) return true;
  try {
    return listLayouts(activeRuntimeConfig().cacheRoot).some((layout) => quickCacheProbe(layout).hasManifest);
  } catch {
    return false;
  }
}

/**
 * Decide whether a cold embedder load should be deferred (issue #507).
 *
 * Interactive query embeddings (`isQuery: true`) must never block the user's
 * turn on a ~700 MB first-use download: on a fresh install the background
 * prefetch is still running, so we fail fast and let the caller degrade to
 * word-only recall. Once the prefetch lands, subsequent turns embed normally.
 * Write/store embeddings (no `isQuery`) always take the blocking load so
 * facts are guaranteed to be embedded.
 */
export function shouldDeferColdEmbedderLoad(options?: { isQuery?: boolean }): boolean {
  return Boolean(options?.isQuery) && (wantUpdate || !isEmbedderReady());
}

/**
 * On a first load the model file is downloaded alone. transformers 4.3.2 awaits
 * the data file before the model file: when the model file fails in that time,
 * the rejection is unhandled and Node ends.
 */
async function downloadModelFileFirst(AutoModel: any, env: any, hfId: string): Promise<void> {
  if (!env?.cacheDir) return;
  const modelFile = path.join(env.cacheDir, hfId, 'onnx', 'model_q4.onnx');
  if (existsSync(modelFile)) return;
  try {
    // Without the data file: downloads the model file only.
    const session = await AutoModel.from_pretrained(hfId, { dtype: 'q4', use_external_data_format: false });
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
export function pinModelDownloads(env: any, model: ModelConfig): void {
  const download = env?.fetch;
  if (typeof download !== 'function' || download.pinned) return; // once
  const pinned = (url: unknown, init?: unknown) => {
    const asked = String(url);
    const ours = asked.startsWith(String(env.remoteHost).replace(/\/*$/, '/')) && asked.includes(`/${model.hfId}/resolve/main/`);
    return download(ours ? asked.replace('/resolve/main/', `/resolve/${model.revision}/`) : url, init);
  };
  env.fetch = Object.assign(pinned, { pinned: true });
}

const loadOnce = retryingOnce(async (load: () => Promise<void>) => load());

/**
 * Generate an embedding vector for the given text.
 *
 * On first call, downloads the embedder bundle (transformers + onnxruntime
 * + the q4 ONNX model) from the pinned GitHub Release, verifies the
 * tarball SHA-256 against the manifest, extracts to
 * `~/.totalreclaw/embedder/v1/`, then loads the model into memory.
 * Subsequent calls reuse the loaded model and run in ~100 ms.
 */
export async function generateEmbedding(
  text: string,
  options?: { isQuery?: boolean },
): Promise<number[]> {
  if (!activeModel) {
    // Issue #507: never block an interactive query turn on a cold ~700 MB
    // bundle download. If this is a query and the bundle isn't ready yet,
    // fail fast so the recall call site falls back to word-only trapdoors;
    // the background prefetch keeps filling the cache for later turns.
    if (shouldDeferColdEmbedderLoad(options)) {
      // Also starts the download again after a failed one.
      void fetchBundle.background().catch(() => {});
      throw new EmbedderNotReadyError();
    }
    await loadOnce(async () => {
    let outdated = false;
    try {
    const model = getModelConfig();
    const cfg = activeRuntimeConfig();
    console.error(
      `[TotalReclaw] Embedding model first-call: fetching bundle ${model.size} from GitHub Releases for v${cfg.rcTag} (cached at ${cfg.cacheRoot}).`,
    );

    const loaded = await fetchBundle();
    outdated = loaded.outdated === true;
    if (loaded.manifest.dimension !== model.dims) {
      throw Object.assign(new Error(
        `embedder bundle dimension ${loaded.manifest.dimension} does not match plugin-expected ${model.dims}. ` +
          `Refusing to use mismatched embedder — vector space drift would corrupt cosine search.`,
      ), { permanent: true });
    }
    if (loaded.manifest.model_id !== model.semanticId) {
      console.error(
        `[TotalReclaw] WARNING: bundled model_id "${loaded.manifest.model_id}" != plugin-expected "${model.semanticId}". Continuing — distillation forward-compat path.`,
      );
    }

    // Resolve the transformers entrypoint via the cache-bound ESM import.
    // The bundled package was generated by `scripts/build-embedder-bundle.mjs`
    // and lives at `<cache>/v1/node_modules/@huggingface/transformers`.
    //
    // Why ESM `import()` and not `require()`: `@huggingface/transformers` v4
    // ships dual CJS/ESM. On Node 24 the CJS `require()` interop returns the
    // module namespace but leaves the named ESM-first exports (`AutoModel`,
    // `AutoTokenizer`, `pipeline`) `undefined`, which surfaces as
    // `autoModel is not a function` and degrades recall to word-only. ESM
    // dynamic `import()` of the resolved entry file URL populates the named
    // exports correctly on every Node version we support. See
    // `makeCacheImport` in embedder-loader.ts.
    //
    // Defensive access (#394 follow-up): `cacheImport` normalizes the
    // namespace so named exports are always top-level, but if the bundle
    // is corrupt or a future Node version changes interop again, we want
    // a CLEAR error here ("transformers bundle did not expose AutoModel")
    // rather than the opaque downstream `autoModel is not a function`.
    // The previous fix silently returned undefined and let the inference
    // call site crash with a misleading message; this guard turns that
    // into an actionable one.
    const transformers = await loaded.cacheImport('@huggingface/transformers') as {
      AutoTokenizer?: unknown;
      AutoModel?: unknown;
      pipeline?: unknown;
      env?: unknown;
      default?: { AutoTokenizer?: unknown; AutoModel?: unknown; pipeline?: unknown; env?: unknown };
    };
    let AutoTokenizer = transformers.AutoTokenizer;
    let AutoModel = transformers.AutoModel;
    let pipeline = transformers.pipeline;
    // Final `.default` fallback — covers any future regression where the
    // loader's normalizer does not run (e.g. a hand-rolled caller).
    if ((!AutoModel || !AutoTokenizer || !pipeline) && transformers.default) {
      AutoTokenizer = AutoTokenizer ?? transformers.default.AutoTokenizer;
      AutoModel = AutoModel ?? transformers.default.AutoModel;
      pipeline = pipeline ?? transformers.default.pipeline;
    }
    if (typeof AutoModel !== 'function' && typeof AutoModel !== 'object') {
      throw new Error(
        `transformers bundle did not expose AutoModel (typeof=${typeof AutoModel}). ` +
          `Bundle may be corrupt or Node ${process.version} ESM-CJS interop ` +
          `incompatible with the bundled @huggingface/transformers entry. ` +
          `Cache at ${cfg.cacheRoot}/v1/.`,
      );
    }

    const env = (transformers.env ?? transformers.default?.env) as { cacheDir?: string } | undefined;
    // OpenClaw 2026.12.19 runs the bundle from a temporary copy of it.
    if (env) env.cacheDir = modelCacheDir(loaded.layout);
    pinModelDownloads(env, model);

    if (model.pooling === 'sentence_embedding') {
      autoTokenizer = await AutoTokenizer.from_pretrained(model.hfId);
      await downloadModelFileFirst(AutoModel, env, model.hfId);
      autoModel = await AutoModel.from_pretrained(model.hfId, {
        dtype: model.dtype as any,
      });
    } else {
      pipelineExtractor = await pipeline('feature-extraction', model.hfId, {
        dtype: model.dtype as any,
      });
    }
    console.error('[TotalReclaw] Embedding model ready. Future calls are in-memory.');
    activeModel = model; // only now: a model that failed to load is not there
    pruneLayouts(activeRuntimeConfig().cacheRoot, loaded.layout.versionRoot);
    } catch (error) {
      // Inside the load: a caller that only gets the last error changes nothing.
      if (outdated) wantUpdate = true;
      noteLoadFailure(error);
      throw error;
    }
    });
    loadFailed = false;
    loggedReason = '';
  }

  const model = activeModel!;

  if (model.pooling === 'sentence_embedding') {
    const inputs = await autoTokenizer(text, { return_tensors: 'pt', padding: true });
    const output = await autoModel(inputs);
    return Array.from(output.sentence_embedding.data as Float32Array);
  } else {
    const input = model.pooling === 'mean' && options?.isQuery
      ? `query: ${text}`
      : text;
    const output = await pipelineExtractor(input, { pooling: model.pooling as any, normalize: true });
    return Array.from(output.data as Float32Array);
  }
}

/**
 * Get the embedding vector dimensionality.
 * Returns 640 for Harrier-OSS-270M-q4.
 */
export function getEmbeddingDims(): number {
  return getModelConfig().dims;
}

/**
 * Get the semantic embedding-model id stamped on each new claim (rc.22+).
 *
 * Forward-compat marker: if a future plugin version distills to a smaller
 * model, claims tagged with the prior id can be re-embedded selectively
 * instead of forcing a vault-wide rebuild. Defaults to the v1 Harrier id —
 * plugin code always tags new claims via this constant, never trusts the
 * model id from a downloaded bundle for write-time tagging.
 */
export function getEmbeddingModelId(): string {
  return getModelConfig().semanticId;
}
