/**
 * Import does not read files from the TotalReclaw folder.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IMPORT_REFUSED = 'Import does not read files from the TotalReclaw folder.';

/** File identity, links followed. Null when there is nothing to read there. */
function identity(p: string): string | null {
  try {
    const s = fs.statSync(p, { bigint: true });
    return `${s.dev}:${s.ino}`;
  } catch {
    return null;
  }
}

/**
 * True when `filePath`, with links resolved, is inside `~/.totalreclaw` or the
 * configured state folder, or is a credentials file in use. Call it before the
 * file is opened.
 *
 * `~` is expanded as the import adapters expand it. Files and folders are
 * compared by identity, not by name, so another spelling of the same place
 * does not pass.
 */
export function isTotalReclawFile(filePath: string): boolean {
  const own = path.join(os.homedir(), '.totalreclaw');
  const refused = new Set(
    [
      own,
      process.env.TOTALRECLAW_STATE_DIR?.trim(),
      path.join(own, 'credentials.json'),
      process.env.TOTALRECLAW_CREDENTIALS_PATH || '/workspace/.totalreclaw/credentials.json',
    ]
      .map((p) => (p ? identity(p) : null))
      .filter((id): id is string => id !== null),
  );

  let current: string;
  try {
    // The system's realpath: ".." after a link is taken from the link's target.
    current = fs.realpathSync.native(filePath.replace(/^~/, os.homedir()));
  } catch {
    return false; // nothing to read
  }
  for (;;) {
    const id = identity(current);
    if (id !== null && refused.has(id)) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
