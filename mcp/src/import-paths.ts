/**
 * Which files the import tools open.
 *
 * Import does not read files from the TotalReclaw folder, and it reads normal
 * files only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IMPORT_REFUSED = 'Import does not read files from the TotalReclaw folder.';
export const IMPORT_NOT_A_FILE = 'Import reads normal files only.';

/** Folders whose entries look like files but are the system's own state. */
const SYSTEM_FOLDERS = ['/proc/', '/sys/', '/dev/'];

/** The self-hosted client's credentials file when none is configured. */
const DEFAULT_SERVER_CREDENTIALS = '/workspace/.totalreclaw/credentials.json';

/**
 * File identity, links followed. Null when there is nothing there.
 *
 * Some file systems give every file inode 0: there the resolved path stands in,
 * case-folded, because many of them ignore case.
 */
function identity(p: string): string | null {
  try {
    const s = fs.statSync(p, { bigint: true });
    if (s.ino !== BigInt(0)) return `${s.dev}:${s.ino}`;
    const real = realPath(p);
    return real === null ? null : `path:${real.toLowerCase()}`;
  } catch {
    return null;
  }
}

function realPath(p: string): string | null {
  try {
    // The system's realpath: ".." after a link is taken from the link's target.
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/** True when `file` (a real path) is, or is inside, a place import leaves alone. */
function isTotalReclawFile(file: string): boolean {
  const own = path.join(os.homedir(), '.totalreclaw');
  const configured = process.env.TOTALRECLAW_CREDENTIALS_PATH || DEFAULT_SERVER_CREDENTIALS;
  const credentials = [path.join(own, 'credentials.json'), configured];
  const real = realPath(configured);
  if (real) credentials.push(real);

  // Copies kept next to a credentials file: its name, also after a dot, plus anything.
  const name = path.basename(file).toLowerCase();
  const folder = identity(path.dirname(file));
  const isCopy = (c: string) => {
    const base = path.basename(c).toLowerCase();
    return (
      (name.startsWith(base) || name.startsWith(`.${base}`)) &&
      folder !== null &&
      folder === identity(path.dirname(c))
    );
  };
  if (credentials.some(isCopy)) return true;

  const places = [
    own,
    process.env.TOTALRECLAW_STATE_DIR?.trim(),
    path.dirname(DEFAULT_SERVER_CREDENTIALS),
    ...credentials,
  ];
  const refused = new Set(places.map((p) => (p ? identity(p) : null)).filter((id) => id !== null));
  for (let current = file; ; current = path.dirname(current)) {
    const id = identity(current);
    if (id !== null && refused.has(id)) return true;
    if (path.dirname(current) === current) return false;
  }
}

/**
 * Why `filePath` must not be imported, or null. Call it before the file is
 * opened.
 *
 * `~` is expanded as the import adapters expand it. Files and folders are
 * compared by identity, not by name, so another spelling of the same place
 * does not pass. A path with nothing behind it passes: the adapter reports it.
 */
export function importPathRefusal(filePath: string): string | null {
  const expanded = filePath.replace(/^~/, os.homedir());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(expanded);
  } catch {
    return null;
  }
  const real = realPath(expanded);
  if (real !== null && isTotalReclawFile(real)) return IMPORT_REFUSED;
  if (real === null || !stat.isFile() || SYSTEM_FOLDERS.some((f) => real.startsWith(f))) {
    return IMPORT_NOT_A_FILE;
  }
  return null;
}
