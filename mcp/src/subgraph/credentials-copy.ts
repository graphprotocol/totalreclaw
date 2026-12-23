/**
 * Copies of `credentials.json` made before it is written over. `setup` and the
 * replace-mode pairing both use this; nothing else makes such a copy.
 * A file may hold a phrase, so only paths are ever reported.
 */
import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';

/** `20261103T010203.456Z-1a2b3c`: UTC to the millisecond plus a random suffix. */
export function copyStamp(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:]/g, '')}-${randomBytes(3).toString('hex')}`;
}

/**
 * Copy the bytes of `credentialsPath` to `<path>.replaced-<stamp>` (mode 0600,
 * exclusive create, so never over an earlier copy). Returns the copy's path.
 * Throws if the copy cannot be made, and leaves no partial copy.
 */
export function copyCredentialsAside(credentialsPath: string, now: Date = new Date()): string {
  const dest = `${credentialsPath}.replaced-${copyStamp(now)}`;
  const data = fs.readFileSync(credentialsPath);
  let created = false;
  try {
    const fd = fs.openSync(dest, 'wx', 0o600);
    created = true;
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    if (created) {
      try {
        fs.unlinkSync(dest);
      } catch {
        // Left behind; the caller does not write either way.
      }
    }
    throw err;
  } finally {
    data.fill(0);
  }
  return dest;
}

/**
 * Call before writing over `credentialsPath`. Any file there can be the only
 * copy of a phrase, so it is copied aside first. Returns that copy's path, or
 * undefined when there is no file. Throws when the copy cannot be made;
 * nothing may be written then.
 */
export function keepExistingCredentials(credentialsPath: string): string | undefined {
  try {
    if (!fs.statSync(credentialsPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    return copyCredentialsAside(credentialsPath);
  } catch {
    throw new Error(
      `No copy of ${credentialsPath} could be made, so nothing was written. ` +
        'Move the file aside and try again.',
    );
  }
}
