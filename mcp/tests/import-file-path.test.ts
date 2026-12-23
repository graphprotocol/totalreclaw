/**
 * Import does not read files from the TotalReclaw folder.
 *
 * Runs against a temporary HOME. The files hold invented text only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IMPORT_REFUSED, isTotalReclawFile } from '../src/import-paths';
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

  test('other files, and files that are not there, pass', () => {
    expect(isTotalReclawFile(file(path.join(home, 'Downloads', 'export.json')))).toBe(false);
    expect(isTotalReclawFile(file(path.join(home, '.totalreclaw-export', 'a.json')))).toBe(false);
    expect(isTotalReclawFile(path.join(root, 'missing.json'))).toBe(false);
  });

  const run = async (args: Record<string, unknown>) => {
    const res = await handleImportFrom({ client: {} } as never, args);
    return JSON.parse(res.content[0].text) as { success: boolean; error?: string };
  };

  test.each(['mem0', 'mcp-memory', 'chatgpt', 'claude', 'gemini'])(
    'totalreclaw_import_from refuses such a path before an adapter sees it: %s',
    async (source) => {
      const toFile = link(path.join(own, 'credentials.json'), path.join(root, 'export.json'));
      expect(await run({ source, file_path: toFile, dry_run: true })).toEqual({
        success: false,
        error: IMPORT_REFUSED,
      });
    },
  );

  test("the MCP memory adapter's default file is checked too", async () => {
    fs.mkdirSync(path.join(home, '.mcp-memory'));
    link(path.join(own, 'credentials.json'), path.join(home, '.mcp-memory', 'memory.jsonl'));
    expect((await run({ source: 'mcp-memory', dry_run: true })).error).toBe(IMPORT_REFUSED);
  });

  test('another path goes on to the adapter', async () => {
    const ok = file(path.join(home, 'export.json'));
    expect((await run({ source: 'claude', file_path: ok, dry_run: true })).error).not.toBe(IMPORT_REFUSED);
  });
});
