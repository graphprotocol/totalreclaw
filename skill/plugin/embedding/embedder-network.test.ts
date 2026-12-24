// scanner-sim: allow — test exercises the lazy-bundle fetch + extract path with a mocked global fetch and reads back extracted files via fs.readFileSync; not shipped in npm package (see files allowlist in package.json).
/**
 * embedder-network.test.ts — regressions for the lazy-embedder retrieval
 * layer shipped in 3.3.1-rc.22.
 *
 * Failure mode this guards against:
 *   rc.21 baseline ships `@huggingface/transformers` + `onnxruntime-node`
 *   in the plugin's npm `dependencies`, which OOM-kills the OpenClaw
 *   gateway during `openclaw plugins install` on small VPS hosts. The
 *   rc.22 fix moves those bundles into a GitHub-Releases tarball that
 *   the plugin streams in on first use. This test suite drives the
 *   fetch + verify + extract path with a mocked `fetch` so it runs in
 *   CI without network access. On the rc.21 baseline the file imports
 *   below fail (module not found), hard-failing this test in the
 *   expected way — proof that the file is genuinely new.
 *
 * Coverage:
 *   1. URL templating — `{rcTag}` + `{bundleVersion}` placeholders are
 *      substituted with URL-encoded values.
 *   2. Hash mismatch — `downloadAndExtractTarGz` refuses to extract when
 *      the streamed bytes hash differently from the manifest's
 *      `tarball_sha256` (security guarantee against silent tampering).
 *   3. Happy path — a hash-matching tarball gets extracted; output files
 *      land at the expected locations.
 *   4. Tar untar — the in-tree minimal USTAR reader correctly handles
 *      regular files and rejects path-traversal entries.
 *
 * Run with: `npx tsx embedder-network.test.ts`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

import {
  buildBundleUrl,
  buildManifestUrl,
  downloadAndExtractTarGz,
  fetchManifestJson,
  untarGzFile,
  streamDownload,
  streamSha256,
} from './embedder-network.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.log(`not ok ${n} - ${name}`);
    failed++;
  }
}

function mkTmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-embedder-network-'));
}

function rmrf(p: string): void {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Tar writer (matches the reader in embedder-network.ts).
// Mirrors the production `scripts/build-embedder-bundle.mjs` output format.
// ---------------------------------------------------------------------------

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644 \0', 100, 8, 'utf8');
  header.write('0000000\0', 108, 8, 'utf8');
  header.write('0000000\0', 116, 8, 'utf8');
  header.write(size.toString(8).padStart(11, '0') + ' ', 124, 12, 'utf8');
  header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + ' ', 136, 12, 'utf8');
  header.write('        ', 148, 8, 'utf8'); // checksum placeholder
  header[156] = '0'.charCodeAt(0);
  header.write('ustar  \0', 257, 8, 'utf8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');
  return header;
}

function makeTarBuffer(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  for (const { name, content } of entries) {
    chunks.push(tarHeader(name, content.length));
    chunks.push(content);
    const pad = Math.ceil(content.length / 512) * 512 - content.length;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function makeTarGz(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const tar = makeTarBuffer(entries);
  return zlib.gzipSync(tar, { level: 6 });
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// Fetch mock — feeds a Buffer body as a streaming Response.
// ---------------------------------------------------------------------------

function makeFetchMock(routes: Map<string, Buffer | string>): typeof fetch {
  return (async (url: string | URL | Request, _init?: RequestInit) => {
    const u = typeof url === 'string' ? url : (url as URL).toString();
    const body = routes.get(u);
    if (body === undefined) {
      return new Response(null, { status: 404, statusText: 'Not Found' });
    }
    if (typeof body === 'string') {
      return new Response(body, { status: 200 });
    }
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length) },
    });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// 1. URL templating
// ---------------------------------------------------------------------------
{
  console.log('# URL templating');
  const u = buildBundleUrl({ rcTag: '3.3.1-rc.22', bundleVersion: 'v1' });
  assert(
    u === 'https://github.com/graphprotocol/totalreclaw/releases/download/v3.3.1-rc.22/embedder-v1.tar.gz',
    'default bundle URL substitutes rcTag + bundleVersion',
  );
  const m = buildManifestUrl({ rcTag: '3.3.1-rc.22', bundleVersion: 'v1' });
  assert(
    m === 'https://github.com/graphprotocol/totalreclaw/releases/download/v3.3.1-rc.22/embedder-v1.manifest.json',
    'default manifest URL substitutes both placeholders',
  );
  const overridden = buildBundleUrl(
    { rcTag: 'X', bundleVersion: 'v9' },
    'https://mirror.example.com/{rcTag}/foo-{bundleVersion}.tar.gz',
  );
  assert(overridden === 'https://mirror.example.com/X/foo-v9.tar.gz', 'custom template applied');
}

// ---------------------------------------------------------------------------
// 2. Hash mismatch refuses to extract
// ---------------------------------------------------------------------------
{
  console.log('# Hash mismatch refuses extraction (security guarantee)');
  const root = mkTmpRoot();
  try {
    const tarGz = makeTarGz([{ name: 'foo.txt', content: Buffer.from('hello\n') }]);
    const fakeUrl = 'https://example.com/embedder-v1.tar.gz';
    const fetchImpl = makeFetchMock(new Map<string, Buffer | string>([[fakeUrl, tarGz]]));
    let threw = false;
    try {
      await downloadAndExtractTarGz(fakeUrl, root, /* expected */ 'd'.repeat(64), {
        fetchImpl,
        log: () => undefined,
      });
    } catch (err) {
      threw = true;
      assert(/hash mismatch/.test(String(err)), 'error message mentions hash mismatch');
    }
    assert(threw === true, 'downloadAndExtractTarGz throws on hash mismatch');
    // After failure, the staging tarball should be cleaned up.
    const lingering = fs.readdirSync(root).filter((n) => n.startsWith('.embedder-download-'));
    assert(lingering.length === 0, 'failed download cleans up staging tarball');
    // No `foo.txt` extracted on hash failure.
    assert(!fs.existsSync(path.join(root, 'foo.txt')), 'extraction did NOT proceed on hash mismatch');
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// 3. Happy path — hash matches → extraction proceeds
// ---------------------------------------------------------------------------
{
  console.log('# Happy path — extract on matching hash');
  const root = mkTmpRoot();
  try {
    const tarGz = makeTarGz([
      { name: 'node_modules/@huggingface/transformers/index.js', content: Buffer.from('console.log("OK");\n') },
      { name: 'node_modules/@huggingface/transformers/package.json', content: Buffer.from('{"name":"@huggingface/transformers"}') },
      { name: 'model/config.json', content: Buffer.from('{"dim":640}') },
    ]);
    const expectedSha = sha256(tarGz);
    const fakeUrl = 'https://example.com/embedder-v1.tar.gz';
    const fetchImpl = makeFetchMock(new Map<string, Buffer | string>([[fakeUrl, tarGz]]));
    const result = await downloadAndExtractTarGz(fakeUrl, root, expectedSha, {
      fetchImpl,
      log: () => undefined,
    });
    assert(result.files === 3, 'extracts the 3 files in the bundle');
    assert(
      fs.existsSync(path.join(root, 'node_modules/@huggingface/transformers/index.js')),
      'transformers/index.js extracted',
    );
    assert(
      fs.existsSync(path.join(root, 'model/config.json')),
      'model/config.json extracted',
    );
    const back = fs.readFileSync(path.join(root, 'node_modules/@huggingface/transformers/index.js'), 'utf8');
    assert(back === 'console.log("OK");\n', 'extracted file matches the input bytes');
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// 4. Tar reader rejects path-traversal entries
// ---------------------------------------------------------------------------
{
  console.log('# Tar reader rejects path-traversal entries');
  const root = mkTmpRoot();
  try {
    const tarBuf = makeTarBuffer([
      { name: '../escape.txt', content: Buffer.from('attempt') },
    ]);
    let threw = false;
    try {
      fs.writeFileSync(path.join(root, 'a.tar.gz'), zlib.gzipSync(tarBuf));
      await untarGzFile(path.join(root, 'a.tar.gz'), path.join(root, 'out'));
    } catch (err) {
      threw = true;
      assert(/path traversal|escapes/.test(String(err)), 'error mentions traversal/escapes');
    }
    assert(threw === true, 'untarGzFile rejects ../ entries');
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// The archive is unpacked as a stream: each named file is checked on the way
// ---------------------------------------------------------------------------
{
  console.log('# Unpack as a stream');
  const root = mkTmpRoot();
  try {
    // Larger than one gunzip chunk, with sizes on and off the block edge.
    const entries = [0, 1, 511, 512, 513, 70_000, 200_000].map((size, i) => ({ name: `f/${i}`, content: crypto.randomBytes(size) }));
    const files = new Map(entries.map((e) => [e.name, { sha256: sha256(e.content), size: e.content.length }]));
    const unpack = async (raw: Buffer, expected: typeof files | undefined, sub: string): Promise<string> => {
      const at = path.join(root, `${sub}.tar.gz`);
      fs.writeFileSync(at, zlib.gzipSync(raw));
      try {
        await untarGzFile(at, path.join(root, sub), expected);
        return '';
      } catch (err) {
        return String(err);
      }
    };
    const good = makeTarBuffer(entries);
    assert((await unpack(good, files, 'good')) === '', 'all files are taken');
    assert(entries.every((e) => fs.readFileSync(path.join(root, 'good', e.name)).equals(e.content)), 'byte for byte');

    const other = new Map(files).set('f/5', { sha256: 'a'.repeat(64), size: 70_000 });
    assert(/not the one the manifest names/.test(await unpack(good, other, 'other')), 'a file with another content is refused');
    assert(!fs.existsSync(path.join(root, 'other', 'f/6')), 'and nothing after it is written');
    const size = new Map(files).set('f/6', { sha256: files.get('f/6')!.sha256, size: 5 });
    assert(/another size/.test(await unpack(good, size, 'size')), 'a file of another size is refused');
    assert(!fs.existsSync(path.join(root, 'size', 'f/6')), 'before it is written');
    assert(/in the middle/.test(await unpack(good.subarray(0, good.length - 100_000), files, 'short')), 'a cut archive is refused');

    const long = `d/${'n'.repeat(150)}`;
    const name = Buffer.from(`${long}\0`);
    const header = (entryName: string, length: number, type: string): Buffer => {
      const block = makeTarBuffer([{ name: entryName, content: Buffer.alloc(length) }]).subarray(0, 512);
      block[156] = type.charCodeAt(0);
      return block;
    };
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
    const withLong = Buffer.concat([header('././@LongLink', name.length, 'L'), pad(name), header('cut-name', 3, '0'), pad(Buffer.from('abc')), Buffer.alloc(1024)]);
    assert((await unpack(withLong, undefined, 'long')) === '' && fs.readFileSync(path.join(root, 'long', long), 'utf8') === 'abc', 'a long name is used');
    const link = Buffer.concat([header('a-link', 0, '2'), Buffer.alloc(1024)]);
    assert((await unpack(link, new Map(), 'link')) === '' && !fs.existsSync(path.join(root, 'link', 'a-link')), 'a link is skipped');
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// Chunk borders, cut headers, names given twice or through a long name
// ---------------------------------------------------------------------------
{
  console.log('# Tar reader at its edges');
  const root = mkTmpRoot();
  try {
    const entries = [3, 700].map((size, i) => ({ name: `f/${i}`, content: crypto.randomBytes(size) }));
    const files = new Map(entries.map((e) => [e.name, { sha256: sha256(e.content), size: e.content.length }]));
    const unpack = async (raw: Buffer, sub: string, chunkSize?: number): Promise<string> => {
      const at = path.join(root, `${sub}.tar.gz`);
      fs.writeFileSync(at, zlib.gzipSync(raw));
      return untarGzFile(at, path.join(root, sub), files, chunkSize).then(() => '', (err) => String(err));
    };
    const good = makeTarBuffer(entries);
    assert((await unpack(good, 'border', 100)) === '', 'headers and padding cut by chunk borders are read');
    assert(entries.every((e) => fs.readFileSync(path.join(root, 'border', e.name)).equals(e.content)), 'byte for byte');
    assert(/in the middle/.test(await unpack(good.subarray(0, 1024 + 100), 'cut')), 'a cut header is refused');
    const twice = makeTarBuffer([entries[0], { name: 'f/0', content: Buffer.from('xyz') }]);
    assert(/not the one the manifest names/.test(await unpack(twice, 'twice')), 'a second file of one name with other content is refused');
    const block = (name: string, length: number, type: string): Buffer => {
      const header = makeTarBuffer([{ name, content: Buffer.alloc(length) }]).subarray(0, 512);
      header[156] = type.charCodeAt(0);
      return header;
    };
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
    const old = Buffer.concat([block('f/0', 3, '\0'), pad(Buffer.from('xyz')), Buffer.alloc(1024)]);
    const oldAt = path.join(root, 'old.tar.gz');
    fs.writeFileSync(oldAt, zlib.gzipSync(old));
    await untarGzFile(oldAt, path.join(root, 'old'));
    assert(fs.existsSync(path.join(root, 'old', 'f/0')), 'a file entry of the old tar format (type byte 0) is written');
    const name = Buffer.from('../out.txt\0');
    const escape = Buffer.concat([block('././@LongLink', name.length, 'L'), pad(name), block('harmless', 0, '0'), Buffer.alloc(1024)]);
    assert(/path traversal/.test(await unpack(escape, 'escape')) && !fs.existsSync(path.join(root, 'out.txt')), '.. through a long name is refused');
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// A download stops on a failed write and at the size the manifest names
// ---------------------------------------------------------------------------
{
  console.log('# Download: failed write, size limit, stalled manifest body');
  const root = mkTmpRoot();
  try {
    const url = 'https://example.com/x';
    const get = (dest: string, maxBytes?: number) =>
      streamDownload(url, dest, { fetchImpl: makeFetchMock(new Map([[url, Buffer.alloc(100)]])), log: () => undefined, maxBytes })
        .then(() => '', (err) => String(err));
    assert(/EISDIR/.test(await get(root)), 'a failed write ends the download with its error');
    assert(/more than the 99 bytes/.test(await get(path.join(root, 'x'), 99)), 'more bytes than named are not taken');
    assert((await get(path.join(root, 'x'), 100)) === '', 'the named size is');

    const stalls = (async (_u: unknown, init?: RequestInit) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      }))) as typeof fetch;
    const late = new Promise<string>((r) => setTimeout(() => r('still waiting'), 2000));
    const got = await Promise.race([
      fetchManifestJson(url, { fetchImpl: stalls, log: () => undefined, timeoutMs: 100 }).then(() => 'read', () => 'given up'),
      late,
    ]);
    assert(got === 'given up', `a manifest body that stalls is given up (${got})`);
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// The download limit counts time without data
// ---------------------------------------------------------------------------
{
  console.log('# Limit without progress');
  const root = mkTmpRoot();
  try {
    const slow = (parts: number, everyMs: number, stall: boolean): typeof fetch =>
      (async (_url: unknown, init?: RequestInit) => {
        let sent = 0;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason));
          },
          async pull(controller) {
            if (sent === parts) return stall ? new Promise<void>(() => {}) : controller.close();
            await new Promise((r) => setTimeout(r, everyMs));
            sent++;
            controller.enqueue(new Uint8Array(10));
          },
        }));
      }) as typeof fetch;
    const get = (fetchImpl: typeof fetch) =>
      streamDownload('https://example.com/x', path.join(root, 'x'), { fetchImpl, log: () => undefined, timeoutMs: 150 })
        .then((r) => `${r.bytes}`, (err) => String(err));
    const long = await get(slow(10, 40, false));
    assert(long === '100', `a slow download that goes on is finished (${long})`);
    const stalled = await get(slow(2, 10, true));
    assert(/no data for/.test(stalled), `one that stops is given up (${stalled})`);
  } finally {
    rmrf(root);
  }
}

// ---------------------------------------------------------------------------
// 5. fetchManifestJson — happy path + 404
// ---------------------------------------------------------------------------
{
  console.log('# fetchManifestJson — happy path + 404');
  const url = 'https://example.com/embedder-v1.manifest.json';
  const goodBody = JSON.stringify({ version: 'v1', model_id: 'harrier-oss-270m-q4', dimension: 640 });
  const fetchImpl = makeFetchMock(new Map<string, Buffer | string>([[url, goodBody]]));
  const parsed = await fetchManifestJson(url, { fetchImpl, log: () => undefined });
  assert(typeof parsed === 'object' && parsed !== null, 'fetchManifestJson returns parsed object');
  let threw = false;
  try {
    await fetchManifestJson('https://example.com/missing.json', {
      fetchImpl: makeFetchMock(new Map()),
      log: () => undefined,
    });
  } catch {
    threw = true;
  }
  assert(threw === true, 'fetchManifestJson throws on 404');
}

// ---------------------------------------------------------------------------
// 6. streamSha256 round-trip
// ---------------------------------------------------------------------------
{
  console.log('# streamSha256 round-trip');
  const root = mkTmpRoot();
  try {
    const file = path.join(root, 'sample.bin');
    const content = Buffer.from('the quick brown fox\n');
    fs.writeFileSync(file, content);
    const expected = sha256(content);
    const got = await streamSha256(file);
    assert(got === expected, 'streamSha256 matches buffer-hash for the same bytes');
  } finally {
    rmrf(root);
  }
}

console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
