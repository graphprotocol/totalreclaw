/**
 * The workspace folders of the host's agents, and the rule for writing in them.
 */
import fs from 'node:fs';
import path from 'node:path';

interface HostApi {
  config?: unknown;
  runtime?: { config?: { current?: () => unknown }; agent?: { resolveAgentWorkspaceDir?: (cfg: unknown, agentId: string) => unknown } };
}

interface LooseConfig {
  agents?: { list?: Array<{ id?: unknown } | null>; entries?: Record<string, unknown> };
}

/**
 * The workspace of each configured agent, resolved by the host's own function
 * (`agents.defaults.workspace`, an agent's own one, `~`, variables, profile).
 *
 * `undefined`: the host does not say. `[]`: nothing is to be written, because
 * the host only lists CLI commands (reading `runtime` then throws).
 */
export function hostWorkspaces(api: unknown): string[] | undefined {
  let agent: NonNullable<HostApi['runtime']>['agent'];
  try {
    agent = (api as HostApi).runtime?.agent;
    void agent?.resolveAgentWorkspaceDir;
  } catch {
    return [];
  }
  if (typeof agent?.resolveAgentWorkspaceDir !== 'function') return undefined;
  // As the config is now: the host takes over changed agents without a restart.
  let cfg = (api as HostApi).config;
  try {
    cfg = (api as HostApi).runtime?.config?.current?.() ?? cfg;
  } catch {
    // The copy from the start.
  }
  const agents = (cfg as LooseConfig | undefined)?.agents;
  const ids = [
    ...(Array.isArray(agents?.list) ? agents.list.map((a) => a?.id) : []),
    ...Object.keys(agents?.entries ?? {}),
  ].filter((id): id is string => typeof id === 'string' && id !== '');
  const out = new Set<string>();
  // Without a list of agents the host has one, `main`.
  for (const id of ids.length > 0 ? ids : ['main']) {
    try {
      const dir = agent.resolveAgentWorkspaceDir(cfg, id);
      if (typeof dir === 'string' && path.isAbsolute(dir)) out.add(dir);
    } catch {
      // This agent's folder is not known.
    }
  }
  return out.size > 0 ? [...out] : undefined;
}

/**
 * Where to write now. A folder that the host names and that does not exist yet
 * is left for a later call. When the host does not say, `fallback` is used.
 */
export function writableWorkspaces(known: string[] | undefined, fallback: string): string[] {
  if (!known) return [fallback];
  return known.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  });
}

// What the host itself takes as a sign that a workspace is not new.
const HOST_SETUP = ['AGENTS.md', 'SOUL.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md', 'MEMORY.md', 'memory'];

/**
 * Whether the host has done its first set-up in `dir`, or will not do one
 * there. A file from us in a new, empty workspace makes the host skip it.
 */
export function setUpByHost(dir: string): boolean {
  return HOST_SETUP.some((name) => {
    try {
      fs.lstatSync(path.join(dir, name));
      return true;
    } catch {
      return false;
    }
  });
}

const MAX_BYTES = 2 * 1024 * 1024;

/**
 * Opens a regular file of at most 2 MB. Never blocks: a named pipe in a
 * workspace must not stop the gateway. Throws for anything else.
 */
export function openRegular(file: string, flags: number): number {
  const fd = fs.openSync(file, flags | fs.constants.O_NONBLOCK);
  const stat = fs.fstatSync(fd);
  if (stat.isFile() && stat.size <= MAX_BYTES) return fd;
  fs.closeSync(fd);
  throw new Error('not a regular file of at most 2 MB');
}

/** The text of such a file. */
export function readRegular(file: string): string {
  const fd = openRegular(file, fs.constants.O_RDONLY);
  try {
    return fs.readFileSync(fd, 'utf-8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether no link on the way from `root` to `file` leads out of `root`. */
export function staysInside(root: string, file: string): boolean {
  let at = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    at = path.join(at, part);
    let link: boolean;
    try {
      link = fs.lstatSync(at).isSymbolicLink();
    } catch {
      // Nothing to follow: not there yet, or the write itself fails.
      return true;
    }
    if (!link) continue;
    try {
      const rel = path.relative(fs.realpathSync(root), fs.realpathSync(at));
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    } catch {
      // A link that leads nowhere.
      return false;
    }
  }
  return true;
}
