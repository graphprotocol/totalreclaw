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
  agents?: {
    defaults?: { skipBootstrap?: unknown; skipOptionalBootstrapFiles?: unknown };
    list?: Array<{ id?: unknown } | null>;
    entries?: Record<string, unknown>;
  };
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
  const cfg = hostConfig(api);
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

/** The host's config as it is now: a change applies without a restart. */
export function hostConfig(api: unknown): unknown {
  try {
    return (api as HostApi).runtime?.config?.current?.() ?? (api as HostApi).config;
  } catch {
    return (api as HostApi).config;
  }
}

/**
 * Whether a `MEMORY.md` may be made in `dir`. The host takes that file as the
 * sign that its first set-up is over: it then deletes `BOOTSTRAP.md`. So not
 * while that file is there, and not before the host has written its own files.
 */
export function mayCreateHeader(dir: string, cfg: unknown): boolean {
  const defaults = (cfg as LooseConfig | undefined)?.agents?.defaults;
  if (defaults?.skipBootstrap === true) return true;
  const has = (name: string): boolean => fs.existsSync(path.join(dir, name));
  if (has('MEMORY.md')) return true;
  const skipped = defaults?.skipOptionalBootstrapFiles;
  const written = Array.isArray(skipped) && skipped.includes('IDENTITY.md') ? 'AGENTS.md' : 'IDENTITY.md';
  return !has('BOOTSTRAP.md') && has(written);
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
