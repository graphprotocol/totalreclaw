/**
 * Copies of `credentials.json` made before it is written over. `setup` and the
 * replace-mode pairing both use this; nothing else makes such a copy. `setup`
 * also removes the copies it no longer needs.
 * A file may hold a phrase, so only paths are ever reported.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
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

/** The part after `.replaced-`: only files named like this are ever removed. */
const COPY_STAMP = /^\d{8}T\d{6}\.\d{3}Z-[0-9a-f]{6}$/;

/** True when `data` holds `phrase`, as written, and no other phrase. */
function holdsOnly(data: Buffer, phrase: string): boolean {
  try {
    const file = JSON.parse(data.toString('utf-8')) as Record<string, unknown>;
    const held = [file?.mnemonic, file?.recovery_phrase].filter((v) => v !== undefined);
    return held.length > 0 && held.every((v) => typeof v === 'string' && v.trim() === phrase);
  } catch {
    return false;
  }
}

/**
 * Call only after `credentialsPath` was written with `phrase` and read back.
 * Removes the copies that nothing is lost with: those that hold only that
 * phrase, and older ones with the same bytes as a newer copy. Returns the
 * copies that stay, oldest first; each can hold another phrase. Never throws.
 */
export function pruneCredentialCopies(credentialsPath: string, phrase: string): string[] {
  const dir = path.dirname(credentialsPath);
  const prefix = `${path.basename(credentialsPath)}.replaced-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const kept: string[] = [];
  const contents: Buffer[] = [];
  // Newest first: the stamp starts with the time.
  for (const name of names.filter((n) => n.startsWith(prefix) && COPY_STAMP.test(n.slice(prefix.length))).sort().reverse()) {
    const copy = path.join(dir, name);
    try {
      if (!fs.lstatSync(copy).isFile()) continue;
      const data = fs.readFileSync(copy);
      if (holdsOnly(data, phrase) || contents.some((c) => c.equals(data))) {
        fs.unlinkSync(copy);
        continue;
      }
      contents.push(data);
    } catch {
      // Not readable or not removable: it stays and is reported.
    }
    kept.push(copy);
  }
  return kept.reverse();
}
