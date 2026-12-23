/**
 * Import does not read files from the TotalReclaw folder.
 *
 * Runs against a temporary HOME. The files hold invented text only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IMPORT_NOT_A_FILE, IMPORT_REFUSED, importPathRefusal } from '../src/import-paths';
import { handleImportBatch } from '../src/tools/import-batch';
import { handleImportFrom } from '../src/tools/import-from';

jest.mock('@totalreclaw/client', () => ({ TotalReclaw: jest.fn() }));

const ENV = ['TOTALRECLAW_STATE_DIR', 'TOTALRECLAW_CREDENTIALS_PATH'] as const;

describe('import file paths', () => {
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let root: string;
  let home: string;
  let own: string;

  const file = (p: string) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'invented text\n');
    return p;
  };
  const link = (target: string, p: string) => {
    fs.symlinkSync(target, p);
    return p;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-import-path-'));
    home = path.join(root, 'home');
    own = path.join(home, '.totalreclaw');
    file(path.join(own, 'credentials.json'));
    file(path.join(own, 'sub', 'notes.json'));
    // Jest's process.env does not reach the native home lookup.
    jest.spyOn(os, 'homedir').mockReturnValue(home);
    delete process.env.TOTALRECLAW_STATE_DIR;
    delete process.env.TOTALRECLAW_CREDENTIALS_PATH;
  });

  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const isTotalReclawFile = (p: string) => importPathRefusal(p) === IMPORT_REFUSED;

  test('a file in the folder, at any depth, also written with ~', () => {
    expect(isTotalReclawFile(path.join(own, 'credentials.json'))).toBe(true);
    expect(isTotalReclawFile(path.join(own, 'sub', 'notes.json'))).toBe(true);
    expect(isTotalReclawFile('~/.totalreclaw/credentials.json')).toBe(true);
    expect(isTotalReclawFile(own)).toBe(true);
  });

  test('links are resolved first', () => {
    const toFile = link(path.join(own, 'credentials.json'), path.join(root, 'export.json'));
    const toDir = link(path.join(own, 'sub'), path.join(root, 'exports'));
    expect(isTotalReclawFile(toFile)).toBe(true);
    expect(isTotalReclawFile(path.join(toDir, 'notes.json'))).toBe(true);
    // ".." after a link goes up from the link's target, not from the link.
    expect(isTotalReclawFile(`${toDir}/../credentials.json`)).toBe(true);
  });

  test('a second name (hard link) for the credentials file', () => {
    const other = path.join(root, 'export.json');
    fs.linkSync(path.join(own, 'credentials.json'), other);
    expect(isTotalReclawFile(other)).toBe(true);
  });

  test('the configured state folder and credentials file', () => {
    const state = path.join(root, 'state');
    const creds = file(path.join(root, 'elsewhere', 'creds.json'));
    const stored = file(path.join(state, 'x.json'));
    expect(isTotalReclawFile(stored)).toBe(false);
    expect(isTotalReclawFile(creds)).toBe(false);
    process.env.TOTALRECLAW_STATE_DIR = state;
    process.env.TOTALRECLAW_CREDENTIALS_PATH = creds;
    expect(isTotalReclawFile(stored)).toBe(true);
    expect(isTotalReclawFile(creds)).toBe(true);
    // The default folder stays refused.
    expect(isTotalReclawFile(path.join(own, 'credentials.json'))).toBe(true);
  });

  test('copies next to a configured credentials file', () => {
    const creds = file(path.join(root, 'elsewhere', 'creds.json'));
    const copies = [
      'creds.json.bak',
      'creds.json.replaced-1700000000',
      'CREDS.JSON.old',
      '.creds.json.tmp-12-0a1b2c',
      '.creds.json.12.0a1b2c3d.tmp',
    ].map((n) => file(path.join(root, 'elsewhere', n)));
    const neighbour = file(path.join(root, 'elsewhere', 'notes.json'));
    const sameName = file(path.join(root, 'other', 'creds.json.bak'));
    process.env.TOTALRECLAW_CREDENTIALS_PATH = creds;
    expect(copies.map(isTotalReclawFile)).toEqual(copies.map(() => true));
    expect(isTotalReclawFile(link(copies[0], path.join(root, 'export.json')))).toBe(true);
    expect(importPathRefusal(neighbour)).toBeNull();
    expect(importPathRefusal(sameName)).toBeNull();
  });

  test('only a normal file, and nothing under the system folders', () => {
    expect(importPathRefusal(path.join(home))).toBe(IMPORT_NOT_A_FILE);
    expect(importPathRefusal('/dev/null')).toBe(IMPORT_NOT_A_FILE);
    if (fs.existsSync('/proc/self/status')) {
      expect(importPathRefusal('/proc/self/status')).toBe(IMPORT_NOT_A_FILE);
      expect(importPathRefusal(link('/proc/self/status', path.join(root, 'status.json')))).toBe(IMPORT_NOT_A_FILE);
      // A way round through /proc to an ordinary file is judged by where it ends.
      expect(importPathRefusal(`/proc/self/root${path.join(own, 'credentials.json')}`)).toBe(IMPORT_REFUSED);
    }
  });

  test('a file system that gives inode 0 still tells files apart', () => {
    const creds = file(path.join(root, 'elsewhere', 'creds.json'));
    const copy = file(path.join(root, 'elsewhere', 'creds.json.bak'));
    const ok = file(path.join(home, 'export.json'));
    const toCreds = link(creds, path.join(root, 'link.json'));
    process.env.TOTALRECLAW_CREDENTIALS_PATH = creds;
    const stat = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, options?: { bigint?: boolean }) => {
      const s = stat(p, options);
      return options?.bigint ? Object.assign(s as object, { ino: BigInt(0) }) : s;
    }) as typeof fs.statSync);
    expect(importPathRefusal(ok)).toBeNull();
    expect(importPathRefusal(file(path.join(root, 'elsewhere', 'notes.json')))).toBeNull();
    for (const p of [path.join(own, 'credentials.json'), path.join(own, 'sub', 'notes.json'), creds, copy, toCreds]) {
      expect(importPathRefusal(p)).toBe(IMPORT_REFUSED);
    }
  });

  test('other files, and files that are not there, pass', () => {
    expect(importPathRefusal(file(path.join(home, 'Downloads', 'export.json')))).toBeNull();
    expect(importPathRefusal(file(path.join(home, '.totalreclaw-export', 'a.json')))).toBeNull();
    expect(importPathRefusal(path.join(root, 'missing.json'))).toBeNull();
  });

  const run = async (handler: typeof handleImportFrom, args: Record<string, unknown>) => {
    const res = await handler({ client: {} } as never, args);
    return JSON.parse(res.content[0].text) as { success: boolean; error?: string };
  };
  const linkToCredentials = () => link(path.join(own, 'credentials.json'), path.join(root, 'export.json'));

  describe.each([
    ['totalreclaw_import_from', handleImportFrom, ['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini']],
    ['totalreclaw_import_batch', handleImportBatch, ['chatgpt', 'claude', 'gemini']],
  ] as const)('%s', (_tool, handler, sources) => {
    test.each(sources)('refuses such a path before an adapter sees it: %s', async (source) => {
      expect(await run(handler, { source, file_path: linkToCredentials(), dry_run: true })).toEqual({
        success: false,
        error: IMPORT_REFUSED,
      });
      expect((await run(handler, { source, file_path: home })).error).toBe(IMPORT_NOT_A_FILE);
    });

    test('another path goes on to the adapter', async () => {
      const ok = file(path.join(home, 'export.json'));
      const { error } = await run(handler, { source: 'claude', file_path: ok, dry_run: true });
      expect([IMPORT_REFUSED, IMPORT_NOT_A_FILE]).not.toContain(error);
    });
  });

  test("the MCP memory adapter's default file is checked too, also for an empty path", async () => {
    fs.mkdirSync(path.join(home, '.mcp-memory'));
    link(path.join(own, 'credentials.json'), path.join(home, '.mcp-memory', 'memory.jsonl'));
    for (const file_path of [undefined, '']) {
      expect((await run(handleImportFrom, { source: 'mcp-memory', file_path, dry_run: true })).error).toBe(
        IMPORT_REFUSED,
      );
    }
  });
});
