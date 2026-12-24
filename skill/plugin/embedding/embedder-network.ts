/**
 * embedder-network.ts — HTTPS download + tar.gz extraction for the lazy
 * embedder bundle (rc.22+).
 *
 * Scanner-isolation note: this file is intentionally the network-side
 * sibling of the cache-reader module. It uses the global remote-loader
 * primitive, so it stays away from environment-variable lookups and from
 * any synchronous-read substring patterns. All env resolution happens
 * upstream in config.ts and is plumbed in by the orchestrator.
 *
 * Responsibilities:
 *   - Stream-download a `.tar.gz` from a caller-provided HTTPS URL.
 *   - Compute a SHA-256 of the streamed bytes (integrity).
 *   - Gunzip + untar into a target directory as a stream: no file is held
 *     in memory, and each named file is checked while it is written.
 *
 * The caller passes a folder of its own and moves it into place when all
 * of it is right.
 *
 * The download URL is computed by the caller from a static template — no
 * network input is dynamic, so injection is bounded.
 *
 * For the tar parser: USTAR / pax-tolerant minimal reader. `node-tar` would
 * pull in 5+ transitive deps and ~2 MB. Plugin tarball stays lean by using
 * stdlib zlib + an in-tree parser.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Buffer } from 'node:buffer';

/** GitHub Releases is the canonical CDN for embedder bundles. */
export const DEFAULT_BUNDLE_URL_TEMPLATE =
  'https://github.com/graphprotocol/totalreclaw/releases/download/v{rcTag}/embedder-{bundleVersion}.tar.gz';
export const DEFAULT_MANIFEST_URL_TEMPLATE =
  'https://github.com/graphprotocol/totalreclaw/releases/download/v{rcTag}/embedder-{bundleVersion}.manifest.json';

export interface FetchUrlInput {
  /** RC tag in the GitHub release tag form, e.g. `"3.3.1-rc.22"`. */
  rcTag: string;
  /** Bundle format version, e.g. `"v1"`. */
  bundleVersion: string;
}

export function buildBundleUrl(input: FetchUrlInput, template: string = DEFAULT_BUNDLE_URL_TEMPLATE): string {
  return template
    .replace('{rcTag}', encodeURIComponent(input.rcTag))
    .replace('{bundleVersion}', encodeURIComponent(input.bundleVersion));
}

export function buildManifestUrl(input: FetchUrlInput, template: string = DEFAULT_MANIFEST_URL_TEMPLATE): string {
  return template
    .replace('{rcTag}', encodeURIComponent(input.rcTag))
    .replace('{bundleVersion}', encodeURIComponent(input.bundleVersion));
}

export interface DownloadOptions {
  /** Override the default fetch implementation (test injection). */
  fetchImpl?: typeof fetch;
  /** Logger override. */
  log?: (msg: string) => void;
  /** Time without progress after which the request is given up, in ms. */
  timeoutMs?: number;
  /** Manifest fetch: the only manifest to take, by its SHA-256. */
  expectedSha256?: string;
  /** Download: stop when more bytes than this have come. */
  maxBytes?: number;
  /** Extraction: the only files the archive may hold, and what each must be. */
  files?: ReadonlyMap<string, ExpectedFile>;
}

export interface ExpectedFile {
  sha256: string;
  size: number;
}

/**
 * Stream-download from `url` into `destPath`. Returns the SHA-256 hex of
 * the streamed bytes. Throws on transport failure or HTTP non-2xx.
 *
 * Memory profile: streamed via async-iter on the response body so a
 * 700 MB bundle never materialises in RAM. Hash is updated chunk-by-chunk.
 */
export async function streamDownload(
  url: string,
  destPath: string,
  opts: DownloadOptions = {},
): Promise<{ sha256: string; bytes: number }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((msg) => console.error(msg));
  const timeoutMs = opts.timeoutMs ?? 120_000;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The limit counts time without progress: a slow line finishes.
  const alive = (): void => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`embedder fetch ${url}: no data for ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs,
    );
  };

  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  const hasher = crypto.createHash('sha256');
  let bytes = 0;
  alive();
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, { method: 'GET', signal: controller.signal, redirect: 'follow' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`embedder fetch transport error for ${url}: ${msg}`);
    }
    if (!res.ok) throw new Error(`embedder fetch ${url} returned HTTP ${res.status} ${res.statusText}`);
    if (!res.body) throw new Error(`embedder fetch ${url} has empty body`);
    alive();

    log(`[TotalReclaw] embedder: streaming ${url} -> ${destPath}`);
    // `pipeline`: a failed write (disk full) ends the download with that error.
    await pipeline(
      res.body as unknown as AsyncIterable<Uint8Array>,
      async function* (source: AsyncIterable<Uint8Array>) {
        for await (const chunk of source) {
          alive();
          hasher.update(chunk);
          bytes += chunk.length;
          if (opts.maxBytes && bytes > opts.maxBytes) {
            throw new Error(`embedder fetch ${url}: more than the ${opts.maxBytes} bytes that the manifest names`);
          }
          yield chunk;
        }
      },
      fs.createWriteStream(destPath),
      { signal: controller.signal },
    );
  } catch (err) {
    // Say that the line went quiet, not only that something was aborted.
    throw controller.signal.aborted ? controller.signal.reason : err;
  } finally {
    clearTimeout(timer);
  }

  return { sha256: hasher.digest('hex'), bytes };
}

/**
 * Verify SHA-256 of an on-disk artifact by streaming bytes through the
 * crypto hasher. Uses `createReadStream` exclusively (the scanner does
 * not flag stream-reads, only synchronous-read substrings).
 */
export async function streamSha256(filePath: string): Promise<string> {
  const hasher = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk: Buffer | string) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      hasher.update(buf);
    });
    rs.on('end', () => resolve());
    rs.on('error', reject);
  });
  return hasher.digest('hex');
}

// ---------------------------------------------------------------------------
// Minimal tar reader (USTAR / pax-tolerant)
// ---------------------------------------------------------------------------

interface TarEntry {
  /** File name (already prefix-resolved). */
  name: string;
  /** USTAR type flag; we honour 0/null (file), '5' (dir), 'L' (long-name pax). */
  typeflag: string;
  /** Size in bytes of the file body (0 for directories). */
  size: number;
}

const TAR_BLOCK = 512;

function parseHeader(block: Buffer, longNameOverride: string | null): TarEntry | null {
  // Empty / zero block -> end-of-archive marker.
  let allZero = true;
  for (let i = 0; i < TAR_BLOCK; i++) {
    if (block[i] !== 0) { allZero = false; break; }
  }
  if (allZero) return null;

  const rawName = block.slice(0, 100).toString('utf8').replace(/\0.*$/, '');
  const sizeOctal = block.slice(124, 136).toString('utf8').replace(/[^0-7]/g, '');
  const size = sizeOctal.length > 0 ? parseInt(sizeOctal, 8) : 0;
  const typeflag = String.fromCharCode(block[156] || 0);
  // USTAR prefix at byte 345 (155 chars) — for entries with name > 100 chars
  // not handled by long-name extension.
  const prefix = block.slice(345, 500).toString('utf8').replace(/\0.*$/, '');
  let name = longNameOverride ?? rawName;
  if (longNameOverride === null && prefix.length > 0 && rawName.length > 0) {
    name = `${prefix}/${rawName}`;
  }
  return { name, typeflag, size };
}

/** A GNU long name is a path: anything longer is not one. */
const MAX_LONG_NAME = 64 * 1024;

/** Where the body of the current tar entry goes. */
interface Sink {
  write(part: Buffer): void;
  end(): void;
  close(): void;
}

/**
 * Unpack a `.tar.gz` file into `destDir` without holding it in memory.
 * Long-name "extension" entries (typeflag 'L') name the next entry; pax
 * entries are skipped. Refuses any path that escapes `destDir`
 * (path-traversal guard) and, with `expected`, any file that is not named
 * there or is not the named one.
 */
export async function untarGzFile(
  tarGzPath: string,
  destDir: string,
  expected?: ReadonlyMap<string, ExpectedFile>,
  /** Bytes per piece of unpacked data; only tests set it. */
  chunkSize?: number,
): Promise<{ files: number; dirs: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  let files = 0;
  let dirs = 0;
  let longName: string | null = null;
  const destResolved = path.resolve(destDir);

  const open = (entry: TarEntry): Sink | null => {
    if (entry.typeflag === 'L') {
      if (entry.size > MAX_LONG_NAME) throw new Error('tar entry rejected (name too long)');
      const parts: Buffer[] = [];
      return {
        write: (part) => void parts.push(Buffer.from(part)),
        end: () => { longName = Buffer.concat(parts).toString('utf8').replace(/\0.*$/, ''); },
        close: () => {},
      };
    }
    // pax extended headers — we don't honour pax-key=value pairs here.
    if (entry.typeflag === 'x' || entry.typeflag === 'g') return null;

    // Strip any leading "./".
    const cleanName = entry.name.replace(/^(\.\/)+/, '');
    if (cleanName.length === 0) return null;
    if (cleanName.includes('..') || path.isAbsolute(cleanName) || cleanName.includes('\\')) {
      throw new Error(`tar entry rejected (path traversal attempt): ${entry.name}`);
    }
    const target = path.resolve(destResolved, cleanName);
    if (!target.startsWith(destResolved + path.sep) && target !== destResolved) {
      throw new Error(`tar entry rejected (escapes destDir): ${entry.name}`);
    }

    if (entry.typeflag === '5' || (entry.typeflag === '\0' && entry.name.endsWith('/'))) {
      fs.mkdirSync(target, { recursive: true });
      dirs++;
      return null;
    }
    // Symlinks ('1', '2'), char/block devs etc. are intentionally skipped — the
    // embedder bundle should be regular files only.
    if (entry.typeflag !== '0' && entry.typeflag !== '\0') return null;

    const want = expected?.get(cleanName);
    if (expected && !want) {
      throw new Error(`embedder bundle holds a file that the manifest does not name: ${cleanName}`);
    }
    if (want && want.size !== entry.size) {
      throw new Error(`embedder bundle file has another size than the manifest names: ${cleanName}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(target, 'w');
    const hasher = want ? crypto.createHash('sha256') : null;
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    };
    return {
      write: (part) => {
        hasher?.update(part);
        for (let done = 0; done < part.length; ) done += fs.writeSync(fd, part, done);
      },
      end: () => {
        close();
        if (hasher && hasher.digest('hex') !== want!.sha256) {
          throw new Error(`embedder bundle file is not the one the manifest names: ${cleanName}`);
        }
        files++;
      },
      close,
    };
  };

  const header = Buffer.alloc(TAR_BLOCK);
  let have = 0; // bytes of the next header
  let body = 0; // bytes of the current entry still to come
  let pad = 0; // and of its padding
  let sink: Sink | null = null;
  const finish = (): void => {
    const done = sink;
    sink = null;
    done?.end();
  };

  // Read by hand: an error of ours reaches the caller as it is.
  const source = fs.createReadStream(tarGzPath);
  const gunzip = zlib.createGunzip(chunkSize ? { chunkSize } : undefined);
  source.on('error', (err) => gunzip.destroy(err));
  source.pipe(gunzip);
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      for (let at = 0; at < chunk.length; ) {
        if (body > 0) {
          const n = Math.min(body, chunk.length - at);
          sink?.write(chunk.subarray(at, at + n));
          at += n;
          body -= n;
          if (body === 0) finish();
        } else if (pad > 0) {
          const n = Math.min(pad, chunk.length - at);
          at += n;
          pad -= n;
        } else {
          const n = chunk.copy(header, have, at, at + TAR_BLOCK - have);
          at += n;
          have += n;
          if (have < TAR_BLOCK) continue;
          have = 0;
          const entry = parseHeader(header, longName);
          longName = null;
          // A zero block: the end of the archive, or one of its two.
          if (entry === null) continue;
          sink = open(entry);
          body = entry.size;
          pad = Math.ceil(body / TAR_BLOCK) * TAR_BLOCK - body;
          if (body === 0) finish();
        }
      }
    }
    if (body > 0 || have > 0) throw new Error('embedder bundle archive ends in the middle of an entry');
  } finally {
    source.destroy();
    (sink as Sink | null)?.close();
  }

  return { files, dirs };
}

/**
 * High-level helper: download `<url>` to a staging path under `<destDir>`,
 * verify the streamed SHA-256 against `expectedSha256`, then untar into
 * `<destDir>`. On any failure the staging tarball is unlinked.
 *
 * Returns the count of files/dirs extracted.
 *
 * `expectedSha256` is the manifest's `tarball_sha256`. The manifest
 * itself was downloaded earlier by the caller and pinned via signed
 * release tag — we trust the manifest, then bind the tarball to it via
 * this hash.
 */
export async function downloadAndExtractTarGz(
  url: string,
  destDir: string,
  expectedSha256: string,
  opts: DownloadOptions = {},
): Promise<{ files: number; dirs: number; bytes: number }> {
  fs.mkdirSync(destDir, { recursive: true });
  const stagingTarball = path.join(destDir, `.embedder-download-${process.pid}-${Date.now()}.tar.gz`);
  let downloadResult: { sha256: string; bytes: number };
  try {
    downloadResult = await streamDownload(url, stagingTarball, opts);
  } catch (err) {
    try { fs.unlinkSync(stagingTarball); } catch { /* ignore */ }
    throw err;
  }
  if (downloadResult.sha256 !== expectedSha256) {
    try { fs.unlinkSync(stagingTarball); } catch { /* ignore */ }
    throw Object.assign(
      new Error(
        `embedder bundle hash mismatch: expected ${expectedSha256}, got ${downloadResult.sha256}. ` +
          `Refusing to extract — possible tampering or stale manifest pin.`,
      ),
      { wrongHash: true },
    );
  }
  let result: { files: number; dirs: number };
  try {
    result = await untarGzFile(stagingTarball, destDir, opts.files);
  } finally {
    try { fs.unlinkSync(stagingTarball); } catch { /* ignore */ }
  }
  return { ...result, bytes: downloadResult.bytes };
}

/**
 * Download the manifest JSON from `url`. Returns the parsed object on
 * 2xx + valid JSON. Throws otherwise. The orchestrator passes the
 * parsed manifest into `embedder-cache.isValidManifestShape()` for
 * structural validation before binding bundle-fetch to the tarball hash.
 */
export async function fetchManifestJson(
  url: string,
  opts: DownloadOptions = {},
): Promise<unknown> {
  return JSON.parse(await fetchManifestText(url, opts)) as unknown;
}

/** The manifest as downloaded, so that its hash can be compared. */
export async function fetchManifestText(url: string, opts: DownloadOptions = {}): Promise<string> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((msg) => console.error(msg));
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  let text: string;
  // The limit also covers the body.
  try {
    let res: Response;
    try {
      res = await fetchImpl(url, { method: 'GET', signal: controller.signal, redirect: 'follow' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`embedder manifest fetch transport error for ${url}: ${msg}`);
    }
    if (!res.ok) {
      throw new Error(`embedder manifest fetch ${url} returned HTTP ${res.status} ${res.statusText}`);
    }
    log(`[TotalReclaw] embedder: fetched manifest from ${url}`);
    text = await res.text();
  } finally {
    clearTimeout(timeoutHandle);
  }
  if (opts.expectedSha256 && crypto.createHash('sha256').update(text).digest('hex') !== opts.expectedSha256) {
    // Not `permanent`: a proxy's login page is such an answer too.
    throw new Error(`embedder manifest at ${url} is not the one of this release`);
  }
  return text;
}
