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

/**
 * Write `body` to `filePath`: temp file (0600), fsync, rename. The file is never
 * half-written and always ends with mode 0600. A link at `filePath` is replaced.
 */
export function writeFileAtomically(filePath: string, body: string): void {
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`,
  );
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, body, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Not created, or already renamed.
    }
    throw err;
  }
}

/** The part after `.replaced-`: only files named like this are listed. */
const COPY_STAMP = /^\d{8}T\d{6}\.\d{3}Z-[0-9a-f]{6}$/;

const KNOWN_FIELDS = ['mnemonic', 'recovery_phrase', 'userId', 'salt', 'serverUrl'];

export interface WrittenSecrets {
  mnemonic?: string;
  salt: string;
  userId?: string;
  serverUrl?: string;
}

/** True when everything in `data` is also in what was just written. */
function holdsNothingElse(data: Buffer, written: WrittenSecrets): boolean {
  try {
    const text = data.toString('utf-8');
    const file = JSON.parse(text) as Record<string, unknown>;
    const phrases = [file.mnemonic, file.recovery_phrase].filter((v) => v !== undefined);
    return (
      Object.keys(file).every((k) => KNOWN_FIELDS.includes(k)) &&
      (['salt', 'userId', 'serverUrl'] as const).every((k) => file[k] === undefined || file[k] === written[k]) &&
      phrases.length > 0 &&
      phrases.every((v) => v === written.mnemonic) &&
      // A key named twice parses to its last value only.
      text.match(/"(mnemonic|recovery_phrase)"\s*:/g)?.length === phrases.length
    );
  } catch {
    return false;
  }
}

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** So that a rename survives a power cut. Windows cannot open a folder for this. */
function syncFolder(dir: string): void {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Remove the copy that this run made, after `credentialsPath` was written and
 * read back, and only when it holds nothing that the new file does not. Another
 * run or a pairing can need any other copy. Never throws; in doubt it stays.
 */
export function removeOwnCopy(credentialsPath: string, copy: string, written: WrittenSecrets): void {
  try {
    const stat = fs.lstatSync(copy);
    if (!stat.isFile() || sameFile(stat, fs.statSync(credentialsPath))) return;
    if (!holdsNothingElse(fs.readFileSync(copy), written)) return;
    syncFolder(path.dirname(fs.realpathSync(credentialsPath)));
    fs.unlinkSync(copy);
  } catch {
    // It stays, and is listed.
  }
}

/**
 * Copies of old files, also of Hermes' `.bak`, by name. Never the file that
 * `credentialsPath` is. Undefined when the folder cannot be read.
 */
export function listCredentialCopies(credentialsPath: string): string[] | undefined {
  const dir = path.dirname(credentialsPath);
  const base = path.basename(credentialsPath);
  const prefixes = [`${base}.replaced-`, `${base}.bak.replaced-`];
  let names: string[];
  let current: fs.Stats;
  try {
    names = fs.readdirSync(dir);
    current = fs.statSync(credentialsPath);
  } catch {
    return undefined;
  }
  return names
    .filter((n) => prefixes.some((p) => n.startsWith(p) && COPY_STAMP.test(n.slice(p.length))))
    .sort()
    .map((n) => path.join(dir, n))
    .filter((copy) => {
      try {
        const stat = fs.lstatSync(copy);
        return stat.isFile() && !sameFile(stat, current);
      } catch {
        return false; // Gone since the folder was read.
      }
    });
}
