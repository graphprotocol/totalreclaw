/**
 * Which files import may read. Import does not read files from the TotalReclaw
 * folder.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG } from '../config.js';

/**
 * File identity, links followed. Null when there is nothing there. A file
 * system without inode numbers answers 0: the resolved path counts then.
 */
function identity(p: string): string | null {
  try {
    const s = fs.statSync(p, { bigint: true });
    return s.ino ? `${s.dev}:${s.ino}` : resolved(p);
  } catch {
    return null;
  }
}

function resolved(p: string): string | null {
  try {
    // The system's realpath: ".." after a link is taken from the link's target.
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * Why import does not open `filePath`, or null. Compares files and folders by
 * identity, links followed.
 */
export function importPathRefusal(filePath: string): string | null {
  const ownFolder = 'Import does not read files from the TotalReclaw folder.';
  // `~` as the adapters expand it.
  const target = resolved(filePath.replace(/^~/, os.homedir()));
  if (target === null) return null; // nothing to read

  const folders = new Set(
    [path.join(os.homedir(), '.totalreclaw'), CONFIG.otherClientStateDir]
      .map((p) => (p ? identity(p) : null))
      .filter((id) => id !== null),
  );
  for (let current = target; ; current = path.dirname(current)) {
    const id = identity(current);
    if (id !== null && folders.has(id)) return ownFolder;
    if (path.dirname(current) === current) break;
  }

  // The client's own files, and copies next to them: the same name plus a
  // suffix, or a temporary file of that name.
  const files = [
    path.join(os.homedir(), '.totalreclaw', 'credentials.json'), // also when another one is in use
    CONFIG.credentialsPath,
    CONFIG.externalCredentialsPath,
    CONFIG.onboardingStatePath,
    CONFIG.pairSessionsPath,
    CONFIG.cachePath,
  ];
  const targetId = identity(target);
  const targetFolder = identity(path.dirname(target));
  for (const own of files) {
    if (!own) continue;
    if (targetId !== null && identity(own) === targetId) return ownFolder;
    for (const place of [own, resolved(own)]) {
      if (
        place &&
        targetFolder !== null &&
        identity(path.dirname(place)) === targetFolder &&
        ['', '.'].some((dot) =>
          path.basename(target).toLowerCase().startsWith(dot + path.basename(place).toLowerCase()))
      ) {
        return ownFolder;
      }
    }
  }

  if (target.startsWith('/proc/') || !fs.statSync(target).isFile()) return 'Import reads only regular files.';
  return null;
}

/** The text of an export. A zip or another binary file must not be read as lines of text. */
export function readImportText(filePath: string): string {
  const bytes = fs.readFileSync(filePath);
  const start = bytes.subarray(0, 2).toString('hex');
  if (start === 'fffe' || start === 'feff') {
    throw new Error('This file is UTF-16 text. Save it as UTF-8.');
  }
  if (bytes.includes(0)) {
    throw new Error(
      'This file is not text. Unpack an archive and pass the file inside it: conversations.json (ChatGPT), ' +
        'My Activity.html or MyActivity.json (Gemini), memory.jsonl (MCP Memory), or a UTF-8 text file (Claude).',
    );
  }
  // A byte order mark would hide the format of the file.
  return bytes.toString('utf-8').replace(/^\uFEFF/, '');
}
