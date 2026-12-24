#!/usr/bin/env node
/**
 * build-embedder-bundle.mjs — produce `embedder-v1.tar.gz` + matching
 * manifest for the rc.22+ lazy-fetch flow.
 *
 * Why this script exists:
 *   The OpenClaw plugin used to ship `@huggingface/transformers` +
 *   `onnxruntime-node` in its dependencies, plus eagerly download the
 *   ONNX model on first use. rc.21 surfaced an OOM-kill failure on a
 *   3.7 GB Hetzner VPS during `openclaw plugins install` because npm's
 *   peak install RAM with those native packages exceeded the host's
 *   available memory. rc.22 splits the install path: the plugin tarball
 *   ships LIGHT (no native deps), and on first call to `embed()` the
 *   plugin downloads `embedder-v1.tar.gz` from a pinned GitHub Release
 *   into `~/.totalreclaw/embedder/v1/` and lazy-loads the model.
 *
 * What this script produces:
 *   - `dist/embedder/embedder-v1.tar.gz`         — the bundle tarball.
 *   - `dist/embedder/embedder-v1.manifest.json`  — verification metadata.
 *
 * Bundle contents:
 *   - `node_modules/@huggingface/transformers`  (the JS code that loads + runs ONNX)
 *   - `node_modules/onnxruntime-node`           (the native runtime)
 *   - what those two depend on, installed with `npm ci` into a temp directory,
 *     except LEFT_OUT below. Only these packages' own files go in, so the
 *     bundle does not depend on what else a version of npm installs.
 *   - `node_modules/sharp`: our stand-in (scripts/embedder-bundle/sharp-stand-in).
 *
 * One tarball serves every platform (#1181): nothing in it may be built for
 * the platform of the build only.
 *
 * Manifest fields:
 *   {
 *     "version": "v1",
 *     "model_id": "harrier-oss-270m-q4",
 *     "dimension": 640,
 *     "tarball_sha256": "<hex of the .tar.gz bytes>",
 *     "tarball_size_bytes": <int>,
 *     "files": [ { "path": "<rel>", "sha256": "<hex>", "size": <int> }, ... ]
 *   }
 *
 * The `tarball_sha256` lets the plugin pin bundle integrity to the
 * manifest. The per-file `files` array lets the plugin re-verify the
 * extracted tree on every boot — the cache is cheap to discard, so any
 * mismatch triggers a re-fetch.
 *
 * The script does NOT bake the model weights into the bundle directly.
 * On first run the bundled `transformers` library will fetch the ONNX
 * model from Hugging Face and populate its own cache under
 * `~/.totalreclaw/embedder/v1/transformers-cache/` (the bundle sets
 * `TRANSFORMERS_CACHE` accordingly via the loader entrypoint). Including
 * the ~344 MB model weights in the bundle is supported via the
 * `--include-model` flag — flip it on for offline / air-gapped releases.
 *
 * Usage:
 *   node scripts/build-embedder-bundle.mjs                      # default
 *   node scripts/build-embedder-bundle.mjs --out-dir dist/embedder
 *   node scripts/build-embedder-bundle.mjs --include-model      # bake ONNX
 *
 * The packages and their versions are fixed by scripts/embedder-bundle/
 * (package.json + package-lock.json); change them there.
 *
 * Pipeline integration (rc.22+):
 *   The `npm-publish.yml` plugin job calls this script after the plugin
 *   tarball is published, then `gh release upload v<rcTag>
 *   embedder-v1.tar.gz embedder-v1.manifest.json` so the artifacts land
 *   on the same GitHub Release the plugin's first-run code points at.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
function getArg(name, def) {
  const idx = args.indexOf(`--${name}`);
  if (idx < 0) return def;
  return args[idx + 1] ?? def;
}
function hasFlag(name) {
  return args.includes(`--${name}`);
}

const OUT_DIR = path.resolve(REPO_ROOT, getArg('out-dir', 'dist/embedder'));
const BUNDLE_VERSION = 'v1';
const MODEL_ID = 'harrier-oss-270m-q4';
const MODEL_DIMENSION = 640;
const PACKAGES_DIR = path.join(__dirname, 'embedder-bundle');
const { dependencies: DEPENDENCIES } = JSON.parse(fs.readFileSync(path.join(PACKAGES_DIR, 'package.json'), 'utf8'));
const TRANSFORMERS_VERSION = DEPENDENCIES['@huggingface/transformers'];
const ONNXRUNTIME_VERSION = DEPENDENCIES['onnxruntime-node'];
const INCLUDE_MODEL = hasFlag('include-model');
// `sharp` is an image library with program files per platform. transformers
// holds its own copy of onnxruntime-web and does not load the package in Node.
const LEFT_OUT = new Set(['sharp', 'onnxruntime-web']);
const SHARP_STAND_IN = path.join(PACKAGES_DIR, 'sharp-stand-in');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(...m) { console.error('[build-embedder-bundle]', ...m); }

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256OfFile(p) {
  return new Promise((resolve, reject) => {
    const hasher = crypto.createHash('sha256');
    const rs = fs.createReadStream(p);
    rs.on('data', (chunk) => hasher.update(chunk));
    rs.on('end', () => resolve(hasher.digest('hex')));
    rs.on('error', reject);
  });
}

// Walk a tree, emit relative paths (POSIX) for each regular file.
function walkFiles(root, base = root) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  // The order of the files is part of the archive's hash.
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of entries) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (e.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return out;
}

// The folders of the wanted packages and of what they depend on.
function packageDirs(stageRoot) {
  const found = new Set();
  const visit = (name, from) => {
    if (LEFT_OUT.has(name)) return;
    // As Node resolves it: the nearest node_modules above `from`.
    let dir = from;
    let at = path.join(dir, 'node_modules', name);
    while (!fs.existsSync(path.join(at, 'package.json'))) {
      if (dir === stageRoot) throw new Error(`${name}, needed by ${from}, is not installed`);
      dir = path.dirname(dir);
      at = path.join(dir, 'node_modules', name);
    }
    if (found.has(at)) return;
    found.add(at);
    const { dependencies = {} } = JSON.parse(fs.readFileSync(path.join(at, 'package.json'), 'utf8'));
    for (const dependency of Object.keys(dependencies)) visit(dependency, at);
  };
  for (const name of Object.keys(DEPENDENCIES)) visit(name, stageRoot);
  return [...found];
}

// Minimal USTAR tar writer (matches embedder-fetch.ts reader).
// Set by the publish workflow, so that the same commit and the same packages
// give the same files: a release step that runs again finds what it uploaded.
const BUILD_TIME = Number(process.env.SOURCE_DATE_EPOCH) || Math.floor(Date.now() / 1000);

function tarHeader(name, size, mode = 0o644, type = '0', mtime = BUILD_TIME) {
  const header = Buffer.alloc(512, 0);
  if (name.length > 100) {
    // Long-name extension (GNU 'L' typeflag) — write a separate header
    // before this entry. We handle that in `tarPack` below.
    throw new Error(`tarHeader cannot inline names > 100 chars; use tarPack`);
  }
  header.write(name, 0, 100, 'utf8');
  header.write(mode.toString(8).padStart(6, '0') + ' \0', 100, 8, 'utf8');
  header.write('0'.repeat(7) + '\0', 108, 8, 'utf8'); // uid
  header.write('0'.repeat(7) + '\0', 116, 8, 'utf8'); // gid
  header.write(size.toString(8).padStart(11, '0') + ' ', 124, 12, 'utf8');
  header.write(mtime.toString(8).padStart(11, '0') + ' ', 136, 12, 'utf8');
  header.write('        ', 148, 8, 'utf8'); // checksum placeholder
  header[156] = type.charCodeAt(0);
  header.write('ustar  \0', 257, 8, 'utf8'); // GNU ustar magic+version
  // Compute checksum.
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return header;
}

function tarLongName(name) {
  const body = Buffer.from(name + '\0', 'utf8');
  const header = Buffer.alloc(512, 0);
  header.write('././@LongLink', 0, 100, 'utf8');
  header.write('0000644 \0', 100, 8, 'utf8');
  header.write('0'.repeat(7) + '\0', 108, 8, 'utf8');
  header.write('0'.repeat(7) + '\0', 116, 8, 'utf8');
  header.write(body.length.toString(8).padStart(11, '0') + ' ', 124, 12, 'utf8');
  header.write('0'.repeat(11) + ' ', 136, 12, 'utf8');
  header.write('        ', 148, 8, 'utf8');
  header[156] = 'L'.charCodeAt(0);
  header.write('ustar  \0', 257, 8, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  const padded = Math.ceil(body.length / 512) * 512;
  const out = Buffer.concat([header, body, Buffer.alloc(padded - body.length, 0)]);
  return out;
}

// Pack an array of `{ name, content }` tuples into a USTAR tar Buffer.
function tarPack(entries) {
  const chunks = [];
  for (const { name, content } of entries) {
    if (name.length > 100) {
      chunks.push(tarLongName(name));
    }
    chunks.push(tarHeader(name.length > 100 ? name.slice(0, 100) : name, content.length, 0o644, '0'));
    chunks.push(content);
    const pad = Math.ceil(content.length / 512) * 512 - content.length;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  // Two zero blocks signal end-of-archive.
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

async function main() {
  log(`Building embedder bundle ${BUNDLE_VERSION} (model=${MODEL_ID}, dim=${MODEL_DIMENSION})`);
  log(`Output dir: ${OUT_DIR}`);
  log(`Transformers: ${TRANSFORMERS_VERSION}, onnxruntime-node: ${ONNXRUNTIME_VERSION}`);
  log(`Include model weights: ${INCLUDE_MODEL ? 'yes' : 'no'}`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Step 1: Stage a temp directory and `npm ci` the locked deps there.
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-embedder-build-'));
  log(`Staging in ${stageRoot}`);

  try {
    for (const name of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(PACKAGES_DIR, name), path.join(stageRoot, name));
    }
    log('Running npm ci...');
    const npmRes = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps'], {
      cwd: stageRoot,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (npmRes.status !== 0) {
      throw new Error(`npm ci failed with exit ${npmRes.status}`);
    }

    // Step 2 (optional): pre-warm the ONNX model into the bundle.
    if (INCLUDE_MODEL) {
      log('Pre-warming ONNX model weights into bundle (--include-model)...');
      const preWarmCachePath = path.join(stageRoot, 'embedder-cache');
      fs.mkdirSync(preWarmCachePath, { recursive: true });
      const preWarmScript = `
        process.env.TRANSFORMERS_CACHE = ${JSON.stringify(preWarmCachePath)};
        // ESM dynamic import — @huggingface/transformers v4 ships dual
        // CJS/ESM, and the CJS require() interop leaves named exports
        // (AutoModel, AutoTokenizer) undefined on Node 24+. Same root
        // cause as the in-plugin loader fix (see embedding.ts).
        (async () => {
          const t = await import('@huggingface/transformers');
          const download = t.env.fetch;
          t.env.fetch = (url, init) => download(String(url).replace('/harrier-oss-v1-270m-ONNX/resolve/main/', '/harrier-oss-v1-270m-ONNX/resolve/d59c919d0159aea2c19ed7d04288fcdd048d0f9c/'), init);
          const tok = await t.AutoTokenizer.from_pretrained('onnx-community/harrier-oss-v1-270m-ONNX');
          const m = await t.AutoModel.from_pretrained('onnx-community/harrier-oss-v1-270m-ONNX', { dtype: 'q4' });
          const inputs = await tok('warmup', { return_tensors: 'pt', padding: true });
          await m(inputs);
          console.log('pre-warm ok');
        })().catch((e) => { console.error(e); process.exit(1); });
      `;
      const warmRes = spawnSync('node', ['-e', preWarmScript], {
        cwd: stageRoot,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, NODE_PATH: path.join(stageRoot, 'node_modules') },
      });
      if (warmRes.status !== 0) {
        throw new Error(`model pre-warm failed with exit ${warmRes.status}`);
      }
    }

    // Step 3: collect the files of the packages + (optional) embedder-cache.
    const filesToBundle = [];
    for (const dir of packageDirs(stageRoot)) {
      const prefix = path.relative(stageRoot, dir).split(path.sep).join('/');
      for (const rel of walkFiles(dir)) {
        // A nested package is taken only when something needs it.
        if (rel.startsWith('node_modules/')) continue;
        filesToBundle.push({ rel: `${prefix}/${rel}`, abs: path.join(dir, rel) });
      }
    }
    for (const rel of walkFiles(SHARP_STAND_IN)) {
      filesToBundle.push({ rel: `node_modules/sharp/${rel}`, abs: path.join(SHARP_STAND_IN, rel) });
    }
    filesToBundle.sort((a, b) => (a.rel < b.rel ? -1 : 1));
    if (INCLUDE_MODEL) {
      const cacheAbs = path.join(stageRoot, 'embedder-cache');
      for (const rel of walkFiles(cacheAbs)) {
        filesToBundle.push({ rel: `transformers-cache/${rel}`, abs: path.join(cacheAbs, rel) });
      }
    }
    log(`Bundling ${filesToBundle.length} files`);

    // Step 4: build the manifest's per-file table.
    const manifestFiles = [];
    const tarEntries = [];
    for (const { rel, abs } of filesToBundle) {
      const content = fs.readFileSync(abs);
      manifestFiles.push({
        path: rel,
        sha256: sha256OfBuffer(content),
        size: content.length,
      });
      tarEntries.push({ name: rel, content });
    }

    // Step 5: pack tar + gzip, write out.
    log('Packing tar...');
    const tarBuffer = tarPack(tarEntries);
    log(`Tar size: ${tarBuffer.length} bytes; gzipping...`);
    const tarGzBuffer = await new Promise((resolve, reject) => {
      zlib.gzip(tarBuffer, { level: 9 }, (err, out) => err ? reject(err) : resolve(out));
    });
    const tarGzPath = path.join(OUT_DIR, `embedder-${BUNDLE_VERSION}.tar.gz`);
    fs.writeFileSync(tarGzPath, tarGzBuffer);
    log(`Wrote ${tarGzPath} (${tarGzBuffer.length} bytes)`);

    const tarballSha = await sha256OfFile(tarGzPath);

    const manifest = {
      version: BUNDLE_VERSION,
      model_id: MODEL_ID,
      dimension: MODEL_DIMENSION,
      tarball_sha256: tarballSha,
      tarball_size_bytes: tarGzBuffer.length,
      files: manifestFiles,
      // Diagnostic — not consumed by the plugin's verifyCache, but useful
      // for ops debugging and air-gapped mirror auditing.
      _meta: {
        built_at: new Date(BUILD_TIME * 1000).toISOString(),
        transformers_version: TRANSFORMERS_VERSION,
        onnxruntime_version: ONNXRUNTIME_VERSION,
        include_model_weights: INCLUDE_MODEL,
      },
    };
    const manifestPath = path.join(OUT_DIR, `embedder-${BUNDLE_VERSION}.manifest.json`);
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    log(`Wrote ${manifestPath}`);
    log(`tarball_sha256: ${tarballSha}`);
  } finally {
    rmrf(stageRoot);
  }

  log('Done.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
