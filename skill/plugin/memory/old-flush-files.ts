/**
 * The dated files that older releases had OpenClaw write to
 * `<workspace>/.totalreclaw/flush/` (#1025). They hold readable memory text and
 * nothing reads them.
 *
 * They are not deleted: after a manual compaction one can be the only copy of
 * what was said. They are made private, and the user is told once. When the
 * workspace or its `.totalreclaw` folder is a link, rights are not changed: the
 * folder is only named.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATED = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

interface LooseAgent {
  id?: string;
  workspace?: string;
}

interface LooseConfig {
  agents?: {
    defaults?: { workspace?: string };
    list?: LooseAgent[];
    entries?: Record<string, LooseAgent | undefined>;
  };
}

/** Every folder that OpenClaw can have used as an agent workspace. */
export function flushWorkspaces(opts: {
  /** The same home folder as the trajectory poller uses, also without `HOME`. */
  home?: string;
  stateDir: string;
  workspaceDir?: string;
  cfg: unknown;
  /** What the host itself names (`hostWorkspaces`). */
  hostDirs?: string[];
}): string[] {
  const { home = os.homedir(), stateDir } = opts;
  const agents = (opts.cfg as LooseConfig | undefined)?.agents;
  const expand = (p: string): string => path.resolve(p.trim().replace(/^~(?=$|\/)/, home));
  const openclawDir = path.join(home, '.openclaw');
  const out = [...(opts.hostDirs ?? []), path.join(openclawDir, 'workspace'), path.join(stateDir, 'workspace')];
  if (opts.workspaceDir) out.push(expand(opts.workspaceDir));
  // A named profile has its workspace in `~/.openclaw`, not in its state folder.
  for (const dir of new Set([openclawDir, stateDir])) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith('workspace-')) out.push(path.join(dir, name));
      }
    } catch {
      // No such folder.
    }
  }
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const shared = text(agents?.defaults?.workspace);
  if (shared) out.push(expand(shared));
  const list: Array<LooseAgent | null | undefined> = [
    ...(Array.isArray(agents?.list) ? agents.list : []),
    ...Object.entries(agents?.entries ?? {}).map(([id, agent]) => ({ ...agent, id })),
  ];
  for (const agent of list) {
    const own = text(agent?.workspace);
    const id = text(agent?.id);
    if (own) out.push(expand(own));
    // An agent without its own workspace gets a folder under the shared one.
    else if (shared && id) out.push(path.join(expand(shared), id));
  }
  return [...new Set(out)];
}

/** Whether the workspace or its `.totalreclaw` folder is a link. */
function behindLink(workspace: string): boolean {
  return [workspace, path.join(workspace, '.totalreclaw')].some((p) => fs.lstatSync(p).isSymbolicLink());
}

/** Makes old flush files private and names their folders once. Never throws. */
export function tidyOldFlushFiles(opts: {
  workspaces: string[];
  /** Remembers which folders the user was told about. */
  noticePath: string;
  log: (line: string) => void;
}): void {
  const found: string[] = [];
  const linked = new Set<string>();
  for (const workspace of new Set(opts.workspaces)) {
    const folder = path.join(workspace, '.totalreclaw', 'flush');
    try {
      // `lstat`: permissions are never changed through a link.
      if (!fs.lstatSync(folder).isDirectory()) continue;
      const files = fs.readdirSync(folder).filter((name) => DATED.test(name));
      if (files.length === 0) continue;
      found.push(folder);
      if (behindLink(workspace)) {
        linked.add(folder);
        continue;
      }
      fs.chmodSync(folder, 0o700);
      for (const name of files) {
        const file = path.join(folder, name);
        if (fs.lstatSync(file).isFile()) fs.chmodSync(file, 0o600);
      }
    } catch (err) {
      const { code, name } = err as NodeJS.ErrnoException;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        opts.log(`old flush files in ${folder} could not be made private (${code ?? name})`);
      }
    }
  }
  if (found.length === 0) return;

  let told: string[] = [];
  try {
    told = fs.readFileSync(opts.noticePath, 'utf-8').split('\n');
  } catch {
    // Nothing told yet.
  }
  const fresh = found.filter((folder) => !told.includes(folder));
  if (fresh.length === 0) return;
  const named = fresh.map((folder) => (linked.has(folder) ? `${folder} (left readable: it is behind a link)` : folder));
  opts.log(
    `Older releases left readable memory text in ${named.join(', ')}. ` +
      'Nothing reads these files, and forgetting a memory does not change them. You can delete them.',
  );
  try {
    fs.mkdirSync(path.dirname(opts.noticePath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(opts.noticePath, fresh.map((folder) => `${folder}\n`).join(''), { mode: 0o600 });
  } catch {
    // Told again at the next start.
  }
}
