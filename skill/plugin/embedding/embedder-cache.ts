/**
 * embedder-cache.ts — pure-FS reader for the lazy embedder bundle (rc.22+).
 *
 * Scanner-isolation note: this module reads from disk AND verifies SHA-256
 * hashes. It MUST NOT contain any of the network-trigger substrings the
 * OpenClaw skill scanner gates on — see `skill/scripts/check-scanner.mjs`
 * for the rule list. The network side of the lazy-retrieval flow lives in a
 * sibling module (the downloader), and the orchestrator imports both.
 *
 * Responsibilities:
 *   - Resolve the on-disk cache layout (`<root>/v1/`, with `manifest.json`
 *     + `node_modules/` + `model/`).
 *   - Synchronously load + parse the manifest JSON.
 *   - Verify the cache is intact: every file listed in `manifest.files`
 *     exists at the expected path with the SHA-256 hash declared in the
 *     manifest. Any mismatch invalidates the cache so the loader rebuilds.
 *
 * The manifest format is the contract between this file and the bundle
 * generation script (`scripts/build-embedder-bundle.mjs`):
 *   {
 *     "version": "v1",                          // bundle format version
 *     "model_id": "harrier-oss-270m-q4",        // semantic model identifier
 *     "dimension": 640,                          // output vector size
 *     "tarball_sha256": "<hex>",                 // informational only here
 *     "tarball_size_bytes": <int>,               // informational only here
 *     "files": [
 *       { "path": "node_modules/.../foo.js", "sha256": "<hex>", "size": <int> },
 *       ...
 *     ]
 *   }
 *
 * Hard rule for this file: stdlib only — `node:fs` + `node:crypto` +
 * `node:path`. No env reads, no remote retrievals.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** Bundle format version — bump only when the on-disk layout changes. */
export const BUNDLE_FORMAT_VERSION = 'v1' as const;

/**
 * Layout: `<cacheRoot>/<BUNDLE_FORMAT_VERSION>/`. The version subdirectory
 * lets us ship `v2/` side-by-side with `v1/` later (e.g. for a distilled
 * model) without invalidating active vaults.
 */
export interface CacheLayout {
  /** Top-level embedder cache directory (e.g. `~/.totalreclaw/embedder/`). */
  root: string;
  /** Versioned bundle root (e.g. `~/.totalreclaw/embedder/v1/`). */
  versionRoot: string;
  /** Path to the manifest JSON file. */
  manifestPath: string;
  /** Path to the extracted node_modules tree (transformers + onnxruntime). */
  nodeModulesPath: string;
  /** Path to the extracted ONNX model directory. */
  modelPath: string;
}

/** `pin`: the folder of one release's bundle, beside the first one (`v1`). */
export function resolveCacheLayout(cacheRoot: string, pin?: string): CacheLayout {
  const versionRoot = path.join(cacheRoot, pin ? `${BUNDLE_FORMAT_VERSION}-${pin.slice(0, 12)}` : BUNDLE_FORMAT_VERSION);
  return {
    root: cacheRoot,
    versionRoot,
    manifestPath: path.join(versionRoot, 'manifest.json'),
    nodeModulesPath: path.join(versionRoot, 'node_modules'),
    modelPath: path.join(versionRoot, 'model'),
  };
}

export interface BundleManifestFileEntry {
  /** Path RELATIVE to the version-root directory (e.g. `node_modules/foo/bar.js`). */
  path: string;
  /** Lowercase hex SHA-256 of the file's content. */
  sha256: string;
  /** Byte size — informational; not load-bearing for verification. */
  size: number;
}

export interface BundleManifest {
  /** Bundle format version. MUST match `BUNDLE_FORMAT_VERSION`. */
  version: string;
  /** Semantic model id, e.g. `"harrier-oss-270m-q4"`. */
  model_id: string;
  /** Output vector dimensionality. */
  dimension: number;
  /** Lowercase hex SHA-256 of the entire .tar.gz tarball. */
  tarball_sha256: string;
  /** Tarball size in bytes. */
  tarball_size_bytes: number;
  /** Per-file integrity table — used by the loader after extraction. */
  files: BundleManifestFileEntry[];
}

/**
 * Synchronously read + parse the manifest. Returns `null` when the file
 * is missing, unreadable, or malformed JSON — callers treat any of those
 * as a cache miss.
 */
export function readManifest(layout: CacheLayout): BundleManifest | null {
  let raw: string;
  try {
    raw = fs.readFileSync(layout.manifestPath, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<BundleManifest>;
    if (!isValidManifestShape(parsed)) return null;
    return parsed as BundleManifest;
  } catch {
    return null;
  }
}

/**
 * Shape guard for a parsed manifest. Strict on every required field; lax
 * on extras so bundle-generation tools may add diagnostic fields without
 * tripping verification.
 */
export function isValidManifestShape(obj: unknown): obj is BundleManifest {
  if (!obj || typeof obj !== 'object') return false;
  const m = obj as Record<string, unknown>;
  if (typeof m.version !== 'string' || m.version.length === 0) return false;
  if (typeof m.model_id !== 'string' || m.model_id.length === 0) return false;
  if (typeof m.dimension !== 'number' || !Number.isFinite(m.dimension) || m.dimension <= 0) return false;
  if (typeof m.tarball_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.tarball_sha256)) return false;
  if (typeof m.tarball_size_bytes !== 'number' || m.tarball_size_bytes < 0) return false;
  if (!Array.isArray(m.files)) return false;
  for (const entry of m.files as unknown[]) {
    if (!entry || typeof entry !== 'object') return false;
    const e = entry as Record<string, unknown>;
    if (typeof e.path !== 'string' || e.path.length === 0) return false;
    if (typeof e.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(e.sha256)) return false;
    if (typeof e.size !== 'number' || e.size < 0) return false;
    // Block path-traversal up front — any `..` segment, absolute path,
    // or backslash makes the entry untrusted.
    if (e.path.includes('..') || e.path.startsWith('/') || e.path.includes('\\')) return false;
  }
  return true;
}

/**
 * Compute the SHA-256 of a file's contents. Returns null on any IO error.
 * Synchronous, in pieces: some files of the bundle are over 100 MB.
 */
export function sha256OfFile(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const hasher = crypto.createHash('sha256');
    const part = Buffer.allocUnsafe(1024 * 1024);
    for (let n; (n = fs.readSync(fd, part, 0, part.length, null)) > 0; ) hasher.update(part.subarray(0, n));
    return hasher.digest('hex');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface VerifyResult {
  ok: boolean;
  /** First failure reason — empty when ok is true. */
  reason: string;
  /** When ok=false, the file that failed (relative path) or `''`. */
  offendingPath: string;
}

/**
 * Verify that every file listed in `manifest.files` exists at the
 * expected path under `layout.versionRoot` with the declared hash.
 *
 * Returns ok=true only when:
 *   - every entry's file exists,
 *   - file size matches,
 *   - SHA-256 matches.
 *
 * Bails on the FIRST failure — the loader's only branch on this is
 * "discard cache + re-build", so we don't need to enumerate every fault.
 */
export function verifyCache(
  layout: CacheLayout,
  manifest: BundleManifest,
): VerifyResult {
  if (manifest.version !== BUNDLE_FORMAT_VERSION) {
    return {
      ok: false,
      reason: `cache manifest version "${manifest.version}" does not match expected "${BUNDLE_FORMAT_VERSION}"`,
      offendingPath: 'manifest.json',
    };
  }
  for (const entry of manifest.files) {
    const abs = path.join(layout.versionRoot, entry.path);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      return { ok: false, reason: `cache missing file: ${entry.path}`, offendingPath: entry.path };
    }
    if (!stat.isFile()) {
      return { ok: false, reason: `cache entry not a regular file: ${entry.path}`, offendingPath: entry.path };
    }
    if (stat.size !== entry.size) {
      return {
        ok: false,
        reason: `cache size mismatch for ${entry.path}: expected ${entry.size}, got ${stat.size}`,
        offendingPath: entry.path,
      };
    }
    const actualHash = sha256OfFile(abs);
    if (actualHash !== entry.sha256) {
      return {
        ok: false,
        reason: `cache hash mismatch for ${entry.path}`,
        offendingPath: entry.path,
      };
    }
  }
  return { ok: true, reason: '', offendingPath: '' };
}

/**
 * Cheap pre-flight before a full verifyCache pass: does the manifest
 * exist and parse to the expected shape with the expected version?
 */
export function quickCacheProbe(layout: CacheLayout): {
  hasManifest: boolean;
  manifest: BundleManifest | null;
} {
  const m = readManifest(layout);
  if (!m) return { hasManifest: false, manifest: null };
  if (m.version !== BUNDLE_FORMAT_VERSION) return { hasManifest: false, manifest: m };
  return { hasManifest: true, manifest: m };
}

/** The bundle folders on disk (`v1` and those of pinned releases, not unfinished ones), newest first. */
export function listLayouts(cacheRoot: string): CacheLayout[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(cacheRoot);
  } catch {
    return [];
  }
  const changed = (layout: CacheLayout): number => {
    try {
      return fs.statSync(layout.manifestPath).mtimeMs;
    } catch {
      return 0;
    }
  };
  return names
    .filter((n) => n === BUNDLE_FORMAT_VERSION || /^v1-[0-9a-f]{12}$/.test(n))
    .map((n) => resolveCacheLayout(cacheRoot, n.split('-')[1]))
    .sort((a, b) => changed(b) - changed(a));
}

/** True when the manifest on disk is, byte for byte, the one with this hash. */
export function manifestHasHash(layout: CacheLayout, sha256: string): boolean {
  return sha256OfFile(layout.manifestPath) === sha256;
}

/** A download folder in which nothing changed for this long is a leftover. */
const LEFTOVER_MS = 3_600_000;

/** True while the process that made the folder runs and still writes to it. */
function inUse(folder: string, pid: number): boolean {
  if (!(pid > 0)) return false; // 0 and NaN would name a process group
  try {
    process.kill(pid, 0);
    const changed = [folder, ...fs.readdirSync(folder).map((n) => path.join(folder, n))].map((p) => fs.statSync(p).mtimeMs);
    return Date.now() - Math.max(...changed) < LEFTOVER_MS;
  } catch {
    return false;
  }
}

/** The folders that this process is putting together now. */
const building = new Set<string>();

const inFolder = (layout: CacheLayout, versionRoot: string): CacheLayout => ({
  ...layout,
  versionRoot,
  manifestPath: path.join(versionRoot, 'manifest.json'),
  nodeModulesPath: path.join(versionRoot, 'node_modules'),
  modelPath: path.join(versionRoot, 'model'),
});

/**
 * Puts the folder `from` in the place of `layout`. The old one is renamed aside
 * first and removed last, so that a kill leaves a whole bundle on disk.
 */
export function swapIn(from: CacheLayout, layout: CacheLayout): void {
  const aside = `${layout.versionRoot}.tmp-old`;
  fs.rmSync(aside, { recursive: true, force: true });
  if (fs.existsSync(layout.versionRoot)) fs.renameSync(layout.versionRoot, aside);
  fs.renameSync(from.versionRoot, layout.versionRoot);
  building.delete(from.versionRoot);
  fs.rmSync(aside, { recursive: true, force: true });
}

/**
 * Folders that a process left behind when it stopped. A whole bundle among them
 * takes the place of `layout` when that one is not whole; the rest is removed.
 */
export function recoverLeftovers(layout: CacheLayout, whole: (at: CacheLayout) => boolean = () => false): void {
  const parent = path.dirname(layout.versionRoot);
  const prefix = `${path.basename(layout.versionRoot)}.tmp-`;
  try {
    for (const name of fs.readdirSync(parent)) {
      const folder = path.join(parent, name);
      if (!name.startsWith(prefix) || building.has(folder)) continue;
      const pid = Number(name.slice(prefix.length));
      // In a container the new process often has the number of the dead one.
      if (pid !== process.pid && inUse(folder, pid)) continue;
      if (whole(inFolder(layout, folder)) && !whole(layout)) swapIn(inFolder(layout, folder), layout);
      else fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch {
    /* no cache folder yet */
  }
}

/** Where a new download is put together. Leftovers are removed first. */
export function unfinishedFolder(layout: CacheLayout): CacheLayout {
  recoverLeftovers(layout);
  const versionRoot = `${layout.versionRoot}.tmp-${process.pid}`;
  fs.rmSync(versionRoot, { recursive: true, force: true });
  building.add(versionRoot);
  return inFolder(layout, versionRoot);
}

/** Removes a folder from `unfinishedFolder` that is not wanted. */
export function dropUnfinished(folder: CacheLayout): void {
  building.delete(folder.versionRoot);
  fs.rmSync(folder.versionRoot, { recursive: true, force: true });
}

/** Free space for a download in `dir`, or `null` when it cannot be read. */
export function freeBytes(dir: string): number | null {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize;
  } catch {
    return null;
  }
}

/** The library keeps the downloaded model inside its own package folder. */
const MODEL_CACHE = path.join('node_modules', '@huggingface', 'transformers', '.cache');

/**
 * Where the model files of one bundle folder are. The library's own default is
 * next to the code that runs, which a host may have copied elsewhere.
 */
export function modelCacheDir(layout: CacheLayout): string {
  return path.join(layout.versionRoot, MODEL_CACHE);
}

/** Hard-links the model files of one bundle folder into another; nothing is moved. */
export function linkModelCache(from: CacheLayout, to: CacheLayout): void {
  const link = (source: string, target: string): void => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const a = path.join(source, entry.name);
      const b = path.join(target, entry.name);
      if (entry.isDirectory()) link(a, b);
      else if (entry.isFile() && !fs.existsSync(b)) {
        fs.mkdirSync(target, { recursive: true });
        fs.linkSync(a, b);
      }
    }
  };
  try {
    link(modelCacheDir(from), modelCacheDir(to));
  } catch {
    /* no model there yet, or no hard links: it is downloaded when needed */
  }
}

/** Keeps the folder in use and the newest other one, and removes the older ones. */
export function pruneLayouts(cacheRoot: string, inUse: string): void {
  for (const { versionRoot } of listLayouts(cacheRoot).filter((l) => l.versionRoot !== inUse).slice(1)) {
    try {
      fs.rmSync(versionRoot, { recursive: true, force: true });
    } catch {
      /* it only takes space */
    }
  }
}
