/**
 * `openclaw totalreclaw export`: the export as a file that only its owner can
 * read. The plugin never removes it.
 */

import fs from 'node:fs';
import path from 'node:path';

import { unreadableNote } from './export-format.js';

/**
 * Writes a new file with mode 0600 in `<stateDir>/exports` (0700). Never writes
 * over a file and never through a link. The name is not the one the MCP server
 * and Hermes use, because they remove their own old exports.
 */
export function writeExportFile(stateDir: string, extension: 'json' | 'md', content: string, now = new Date()): string {
  const dir = path.join(stateDir, 'exports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('the exports folder is a link or a file');
  fs.chmodSync(dir, 0o700);
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  for (let n = 1; ; n++) {
    const file = path.join(dir, `openclaw-export-${stamp}${n > 1 ? `-${n}` : ''}.${extension}`);
    let fd: number;
    try {
      // `wx` is O_EXCL: it fails on any name that exists, links included.
      fd = fs.openSync(file, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST' && n < 100) continue;
      throw err;
    }
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } catch (err) {
      fs.closeSync(fd);
      fs.rmSync(file, { force: true }); // half a file must not look like an export
      throw err;
    }
    fs.closeSync(fd);
    return file;
  }
}

/** What `openclaw totalreclaw export` prints. */
export function exportReport(count: number, unreadable: number, file: string | null): string {
  const warning = unreadable > 0 ? `${unreadableNote(unreadable)}\n` : '';
  if (file === null) return `${warning}There are no memories to export.\n`;
  return (
    `${warning}Exported ${count} memories to ${file}\n` +
    'The file is readable text, not encrypted: anyone who can read it can read your memories. ' +
    'TotalReclaw does not delete it.\n'
  );
}
