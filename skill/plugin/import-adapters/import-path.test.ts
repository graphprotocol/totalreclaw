/**
 * Import does not read files from the TotalReclaw folder. Runs against a
 * temporary HOME; the files hold invented text only.
 *
 * Run with: npx tsx import-adapters/import-path.test.ts
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, after } from 'node:test';
import { syncBuiltinESMExports } from 'node:module';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-import-path-'));
const home = path.join(root, 'home');
const own = path.join(home, '.totalreclaw');
const elsewhere = path.join(root, 'elsewhere');
process.env.HOME = home;
process.env.TOTALRECLAW_CREDENTIALS_PATH = path.join(elsewhere, 'creds.json');
process.env.TOTALRECLAW_STATE_DIR = path.join(root, 'state');
process.env.TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH = path.join(elsewhere, 'external.json');

const { getAdapter } = await import('./index.js');

const file = (p: string) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '[{"id":"1","memory":"the user likes tea"}]');
  return p;
};
const link = (target: string, p: string) => {
  fs.symlinkSync(target, p);
  return p;
};

const inside = [
  file(path.join(own, 'credentials.json')),
  file(path.join(own, 'sub', 'notes.json')),
  '~/.totalreclaw/credentials.json',
  file(path.join(root, 'state', 'a.json')),
  file(path.join(elsewhere, 'creds.json')),
  file(path.join(elsewhere, 'creds.json.bak')),
  file(path.join(elsewhere, '.creds.json.123.abcd.tmp')),
  file(path.join(elsewhere, 'external.json')),
];
inside.push(link(path.join(own, 'credentials.json'), path.join(root, 'link.json')));
inside.push(path.join(link(own, path.join(root, 'folder-link')), 'sub', 'notes.json'));
fs.linkSync(path.join(own, 'credentials.json'), path.join(root, 'hard.json'));
inside.push(path.join(root, 'hard.json'));
const fine = [file(path.join(elsewhere, 'export.json')), file(path.join(home, 'conversations.json'))];

after(() => fs.rmSync(root, { recursive: true, force: true }));

const SOURCES = ['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini'] as const;
const read = (source: (typeof SOURCES)[number], file_path?: string) => getAdapter(source).parse({ file_path });

test('Import does not read files from the TotalReclaw folder', async () => {
  for (const source of SOURCES.filter((s) => s !== 'mem0')) {
    for (const p of inside) {
      const result = await read(source, p);
      assert.deepEqual(result.errors, ['Import does not read files from the TotalReclaw folder.'], `${source} ${p}`);
      assert.equal(result.facts.length + result.chunks.length, 0, `${source} ${p}`);
    }
  }
});

test('Import reads only regular files', async () => {
  // macOS has no /proc.
  for (const p of [elsewhere, '/dev/null', '/proc/self/status'].filter((f) => fs.existsSync(f))) {
    const result = await read('mcp-memory', p);
    assert.match(result.errors.join(), /^Import does not read|^Import reads only regular files/, p);
    assert.equal(result.facts.length, 0, p);
  }
});

test('other files are read as before', async () => {
  for (const p of fine) {
    const result = await read('mcp-memory', p);
    assert.ok(!result.errors.join().startsWith('Import '), p);
  }
});

test('the default MCP memory path follows the same rule', async () => {
  fs.mkdirSync(path.join(home, '.mcp-memory'), { recursive: true });
  fs.symlinkSync(path.join(own, 'credentials.json'), path.join(home, '.mcp-memory', 'memory.jsonl'));
  for (const file_path of [undefined, '']) {
    const result = await read('mcp-memory', file_path);
    assert.deepEqual(result.errors, ['Import does not read files from the TotalReclaw folder.']);
  }
});

test('a file system without inode numbers: paths are compared', async () => {
  const real = fs.default.statSync;
  fs.default.statSync = ((...args: unknown[]) => {
    const stat = (real as (...a: unknown[]) => fs.BigIntStats)(...args);
    if (stat && typeof stat.ino === 'bigint') stat.ino = 0n;
    return stat;
  }) as typeof fs.default.statSync;
  syncBuiltinESMExports();
  try {
    for (const p of fine) {
      const result = await read('mcp-memory', p);
      assert.ok(!result.errors.join().startsWith('Import '), p);
    }
    for (const p of inside.filter((f) => !f.endsWith('hard.json'))) {
      const result = await read('mcp-memory', p);
      assert.deepEqual(result.errors, ['Import does not read files from the TotalReclaw folder.'], p);
    }
  } finally {
    fs.default.statSync = real;
    syncBuiltinESMExports();
  }
});

test('a zip or another binary file is refused, not read as text', async () => {
  const zip = path.join(elsewhere, 'export.zip');
  // A zip's first bytes: the signature, then fields with zero bytes.
  fs.writeFileSync(zip, Buffer.concat([Buffer.from('PK\x03\x04\x14\x00\x00\x00', 'latin1'), Buffer.from('some compressed bytes\nmore of them\n')]));
  for (const source of SOURCES.filter((s) => s !== 'mem0')) {
    const result = await read(source, zip);
    assert.match(result.errors.join(), /This file is not text/, source);
    assert.equal(result.facts.length + result.chunks.length, 0, source);
  }
});

const written = (name: string, bytes: Buffer) => {
  const p = path.join(elsewhere, name);
  fs.writeFileSync(p, bytes);
  return p;
};
const MARK = Buffer.from([0xef, 0xbb, 0xbf]);

test('a byte order mark is removed, and other UTF-8 text reads as before', async () => {
  const lines = ['{"type":"entity","name":"Ada","entityType":"person","observations":["likes crème brûlée"]}', ''].join('\n');
  const result = await read('mcp-memory', written('mark.jsonl', Buffer.concat([MARK, Buffer.from(lines)])));
  assert.deepEqual(result.errors, []);
  assert.match(result.facts.map((f) => f.text).join(), /crème brûlée/);
  const json = JSON.stringify([{ title: 't', mapping: {} }]);
  const chat = await read('chatgpt', written('mark.json', Buffer.concat([MARK, Buffer.from(json)])));
  assert.equal(chat.chunks.length, 0, 'seen as JSON, not as a line of text');
});

test('a UTF-16 file is refused with what to do', async () => {
  const text = Buffer.from('I like green tea\nI live in Porto\n', 'utf16le');
  for (const [name, bytes] of [['le.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), text])], ['be.txt', Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text).swap16()])]] as const) {
    const result = await read('claude', written(name, bytes));
    assert.match(result.errors.join(), /This file is UTF-16 text\. Save it as UTF-8\./, name);
    assert.equal(result.chunks.length, 0, name);
  }
});

test('the default MCP memory file says why it was not read', async () => {
  const p = path.join(home, '.mcp-memory', 'memory.jsonl');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.rmSync(p, { force: true }); // an earlier test leaves a link here
  fs.writeFileSync(p, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]));
  assert.match((await read('mcp-memory')).errors.join(), /This file is not text/);
  fs.rmSync(p);
  assert.match((await read('mcp-memory')).errors.join(), /No content, file_path, or file at default path/);
});

test('the answer of an import says why the file was not read', async () => {
  const { handlePluginImportFrom } = await import('../import/import-runtime.js');
  const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
  const result = await handlePluginImportFrom({ source: 'chatgpt', file_path: path.join(elsewhere, 'export.zip') }, log);
  assert.match(String(result.error), /This file is not text.*conversations\.json/s);
});
