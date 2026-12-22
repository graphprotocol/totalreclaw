/**
 * Copies of `credentials.json` made before it is written over. `setup` and the
 * replace-mode pairing both use this; nothing else makes such a copy.
 * A file may hold a phrase, so only paths are ever reported.
 */
import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { TextDecoder } from 'node:util';

/** `20261103T010203.456Z-1a2b3c`: UTC to the millisecond plus a random suffix. */
export function copyStamp(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:]/g, '')}-${randomBytes(3).toString('hex')}`;
}

/**
 * Copy the bytes of `credentialsPath` to `<path>.<label>-<stamp>` (mode 0600,
 * exclusive create, so never over an earlier copy). Returns the copy's path.
 * Throws if the copy cannot be made, and leaves no partial copy.
 */
export function copyCredentialsAside(
  credentialsPath: string,
  label: 'replaced' | 'unreadable',
  now: Date = new Date(),
): string {
  const dest = `${credentialsPath}.${label}-${copyStamp(now)}`;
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

/** An empty file, or a UTF-8 JSON object. */
function needsNoCopy(data: Buffer): boolean {
  if (/^[\t\n\v\f\r ]*$/.test(data.toString('latin1'))) return true;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

/**
 * Call before writing over `credentialsPath`. A file that is not UTF-8 or not a
 * JSON object can be the only copy of a phrase, so it is copied aside first.
 * Returns that copy's path, or undefined when there is nothing to keep: no
 * file, an empty one or a readable one. Throws when the copy cannot be made;
 * nothing may be written then.
 * Same rule as Python's `keep_unreadable_credentials`.
 */
export function keepUnreadableCredentials(credentialsPath: string): string | undefined {
  try {
    if (!fs.statSync(credentialsPath, { throwIfNoEntry: false })?.isFile()) return undefined;
    const data = fs.readFileSync(credentialsPath);
    const readable = needsNoCopy(data);
    data.fill(0);
    return readable ? undefined : copyCredentialsAside(credentialsPath, 'unreadable');
  } catch {
    throw new Error(
      `${credentialsPath} cannot be read, and no copy of it could be made, so nothing ` +
        'was written. Move the file aside and try again.',
    );
  }
}
