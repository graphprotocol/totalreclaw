/**
 * `openclaw totalreclaw export`: the export as a file that only its owner can
 * read. The plugin never removes it.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { allNotes, forgottenLeftOutNote, RECENT_NOTE, type ExportGaps } from './export-format.js';

// The name of every client. Not `totalreclaw-export-`: older Hermes versions remove those.
const PREFIX = 'totalreclaw-memories-';
const UNFINISHED = /^totalreclaw-memories-.*\.tmp$/;
const UNFINISHED_AGE_MS = 3_600_000;

/** Removes what a killed export left behind. Finished exports are never removed. */
function removeUnfinished(dir: string, now: number): void {
  for (const name of fs.readdirSync(dir)) {
    if (!UNFINISHED.test(name)) continue;
    try {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs > UNFINISHED_AGE_MS) fs.unlinkSync(file);
    } catch {
      // Another export removed it.
    }
  }
}

/** Gives the whole file its name. False when the name is taken: a link counts. */
function publish(tmp: string, file: string): boolean {
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    // A file system without hard links. A link that points nowhere is also a taken name.
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    fs.renameSync(tmp, file);
  }
  return true;
}

/**
 * Writes a new file with mode 0600 in `<stateDir>/exports` (0700). The file has
 * its name only when it is whole. Never writes over a file and never through a
 * link.
 */
export function writeExportFile(stateDir: string, extension: 'json' | 'md', content: string, now = new Date()): string {
  const dir = path.join(stateDir, 'exports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('the exports folder is a link or a file');
  fs.chmodSync(dir, 0o700);
  removeUnfinished(dir, Date.now());
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const tmp = path.join(dir, `${PREFIX}${stamp}-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  // `wx` is O_EXCL: it fails on any name that exists, links included.
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let n = 1; n <= 100; n++) {
      const file = path.join(dir, `${PREFIX}${stamp}${n > 1 ? `-${n}` : ''}.${extension}`);
      if (publish(tmp, file)) return file;
    }
    throw new Error('no free file name');
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** What `openclaw totalreclaw export` prints. */
export function exportReport(count: number, gaps: ExportGaps, file: string | null): string {
  const warning = [
    ...allNotes(gaps),
    ...(gaps.forgottenLeftOut ? [forgottenLeftOutNote(gaps.forgottenLeftOut)] : []),
  ].map((n) => `${n}\n`).join('');
  if (file === null) return `${warning}There are no memories to export.\n`;
  return (
    `${warning}Exported ${count} memories to ${file}\n` +
    'The file is readable text, not encrypted: anyone who can read it can read your memories. ' +
    'Move it to a safe place and delete it when you no longer need it. TotalReclaw does not delete it.\n' +
    `${RECENT_NOTE}\n`
  );
}
