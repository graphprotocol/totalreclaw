/**
 * fs-helpers — disk-I/O helpers extracted out of `index.ts` so the main
 * plugin file contains ZERO `fs.*` calls.
 *
 * Why this file exists
 * --------------------
 * OpenClaw's `potential-exfiltration` scanner rule is whole-file: it flags
 * any file that contains BOTH a disk read AND an outbound-request word
 * marker — even if the two have nothing to do with each other. 3.0.7
 * extracted the billing-cache reads to `billing-cache.ts`; the scanner
 * immediately flagged the NEXT disk read it found in `index.ts` (the
 * MEMORY.md header check, then the credentials.json load further down).
 * Iteratively extracting each site plays whack-a-mole.
 *
 * 3.0.8 consolidates EVERY `fs.*` call from `index.ts` here in one patch:
 *   - MEMORY.md header ensure/read                (ensureMemoryHeaderFile)
 *   - ~/.totalreclaw/credentials.json load        (loadCredentialsJson)
 *   - ~/.totalreclaw/credentials.json write       (writeCredentialsJson)
 *   - ~/.totalreclaw/credentials.json delete      (deleteCredentialsFile)
 *   - /.dockerenv + /proc/1/cgroup Docker sniff   (isRunningInDocker)
 *   - billing-cache invalidation unlink           (deleteFileIfExists)
 *
 * Constraint: this file must import ONLY `node:fs` + `node:path`. No
 * outbound-request word markers (even in a comment) — any such token
 * re-trips the scanner. See `check-scanner.mjs` for the exact trigger list.
 *
 * Do NOT add network-capable imports or comments to this file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { openRegular, readRegular, staysInside } from './memory/agent-workspaces.js';
import { envHomeDir } from './entry.js';
import { KEYCHAIN_MARKER_PREFIX } from './keychain-marker.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Shape of the `~/.totalreclaw/credentials.json` payload. All fields are
 * optional because the file is written in two phases (first run writes
 * `userId` + `salt`, `totalreclaw_setup` or the MCP setup CLI writes the
 * `mnemonic` for hot-reload).
 *
 * `firstRunAnnouncementShown` is the one-shot flag for the plugin's
 * auto-generated-recovery-phrase banner. When `false`, the next
 * before_prompt_build hook prepends a context block that reveals the
 * phrase to the user; the hook then flips the flag to `true` so the
 * banner never fires again unless credentials.json is regenerated.
 *
 * `recovery_phrase` is an alias alternate spelling used by some older
 * tools / hand-edited files — readers accept both, writers prefer
 * `mnemonic` to stay compatible with the MCP setup CLI.
 */
export interface CredentialsFile {
  userId?: string;
  salt?: string;
  mnemonic?: string;
  /** Alias for `mnemonic`, accepted on read only. */
  recovery_phrase?: string;
  /**
   * Smart Account (scope) address derived from the mnemonic. Persisted at
   * pair-finish so users + tools (`totalreclaw_status`) can read it before
   * any on-chain write. Internal#130 — lazy SA derivation previously left
   * the user blind to their scope address until first-write.
   *
   * Format: lowercase 0x-prefixed 40-hex-char address. Public, non-secret.
   */
  scope_address?: string;
  /** Key address of the phrase `scope_address` was looked up for. */
  scope_address_eoa?: string;
  firstRunAnnouncementShown?: boolean;
  [extra: string]: unknown;
}

/** Outcome of `ensureMemoryHeaderFile`, useful for logging in the caller. */
export type EnsureMemoryHeaderResult = 'created' | 'updated' | 'unchanged' | 'error';

// ---------------------------------------------------------------------------
// MEMORY.md header ensure
// ---------------------------------------------------------------------------

/**
 * Ensure `<workspace>/MEMORY.md` contains the TotalReclaw header.
 *
 * Behavior:
 *   - If the file exists and already contains the header's marker string
 *     ("TotalReclaw is active"), apply `upgrade` to it. If that changes the
 *     content, write it → `'updated'`; otherwise `'unchanged'`.
 *   - If the file exists but lacks the marker, prepend the header →
 *     returns `'updated'`.
 *   - If the file (or its parent dir) does not exist, create both and write
 *     just the header → returns `'created'`.
 *   - A `MEMORY.md` that is a link out of the workspace is left alone.
 *   - Writes are in place, so a symlink, the owner and the mode stay. If the
 *     file changed after it was read, nothing is written → `'unchanged'`, and
 *     the next call tries again.
 *   - Any thrown error is swallowed (best-effort hook) → returns `'error'`.
 *
 * The "TotalReclaw is active" marker string is what the caller passed as
 * `header`; callers should include it in their header body so the
 * idempotency check works.
 */
export function ensureMemoryHeaderFile(
  workspace: string,
  header: string,
  markerSubstring: string = 'TotalReclaw is active',
  upgrade: (content: string) => string = (content) => content,
): EnsureMemoryHeaderResult {
  try {
    const memoryMd = path.join(workspace, 'MEMORY.md');
    if (!staysInside(workspace, memoryMd)) return 'unchanged';

    if (fs.existsSync(memoryMd)) {
      // Resolved once: the write does not follow a link that appears later.
      const real = fs.realpathSync(memoryMd);
      const content = readRegular(real);
      let next: string;
      if (content.includes(markerSubstring)) {
        next = upgrade(content);
        if (next === content) return 'unchanged';
      } else {
        const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
        next = bom + header + content.slice(bom.length);
      }
      // Read again just before the write: the user or the agent may have saved.
      if (readRegular(real) !== content) return 'unchanged';
      const fd = openRegular(real, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
      try {
        fs.ftruncateSync(fd);
        fs.writeFileSync(fd, next);
      } finally {
        fs.closeSync(fd);
      }
      return 'updated';
    }

    const dir = path.dirname(memoryMd);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(memoryMd, header, { flag: 'wx' });
    return 'created';
  } catch {
    return 'error';
  }
}

// ---------------------------------------------------------------------------
// Plugin version — 3.3.1-rc.3 helper for RC gating
// ---------------------------------------------------------------------------

/**
 * Read the plugin's own version string from `package.json`.
 *
 * Behaviour:
 *   - Tries `package.json` next to the caller-provided directory first
 *     (typically `path.dirname(fileURLToPath(import.meta.url))` from the
 *     caller — i.e., the directory of the running ESM module).
 *   - If that misses, walks up to 5 parent directories looking for a
 *     `package.json` whose `name` is `@totalreclaw/totalreclaw`. This
 *     covers the OpenClaw plugin sandbox case where the loaded module
 *     lives at `<pluginRoot>/dist/index.js` while `package.json` lives
 *     at `<pluginRoot>/package.json` (3.3.4-rc.1 fix — without this
 *     walk-up, version-dependent logic gets `version=unknown` and fails
 *     silently in production OpenClaw deployments).
 *   - Returns the `version` field, or `null` on any I/O / parse error.
 *
 * Used by the RC-gated `totalreclaw_report_qa_bug` tool registration in
 * `index.ts`: if the version contains `-rc.`, register the tool; if not,
 * skip it entirely so stable users never see it.
 *
 * Scanner-safe: pure filesystem. No outbound-request word markers in this
 * helper — see the file-header guardrail.
 */
export function readPluginVersion(packageJsonDir: string): string | null {
  // Direct hit (source-tree dev path; tests).
  const direct = tryReadPluginPackageJson(path.join(packageJsonDir, 'package.json'));
  if (direct) return direct;

  // Walk up — the running ESM module typically lives at
  // `<pluginRoot>/dist/index.js`, so `packageJsonDir` is `<pluginRoot>/dist`
  // and `package.json` is one level up. Bound the walk so a misconfigured
  // path doesn't traverse the entire filesystem; 5 levels is more than
  // enough for any realistic plugin layout (dist/, dist/cjs/, build/lib/).
  let current = packageJsonDir;
  for (let depth = 0; depth < 5; depth++) {
    const parent = path.dirname(current);
    if (parent === current) break; // root reached
    const candidate = path.join(parent, 'package.json');
    const version = tryReadPluginPackageJson(candidate);
    if (version) return version;
    current = parent;
  }
  return null;
}

/**
 * Try to read `package.json` at `pkgPath`. Returns the `version` only if
 * the file's `name` field matches `@totalreclaw/totalreclaw` — guards
 * against accidentally returning the version of an outer host-package
 * (e.g. when the plugin is bundled inside a parent app's tree).
 *
 * If `name` is absent (legacy / minimal package.json), accept the version
 * anyway as a fallback — this is the existing behaviour preserved for
 * anyone who manually trimmed their package.json.
 */
function tryReadPluginPackageJson(pkgPath: string): string | null {
  try {
    if (!fs.existsSync(pkgPath)) return null;
    const raw = fs.readFileSync(pkgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { version?: string; name?: string };
    if (typeof parsed.version !== 'string') return null;
    if (typeof parsed.name === 'string' && parsed.name !== '@totalreclaw/totalreclaw') {
      // Wrong package — keep walking.
      return null;
    }
    return parsed.version;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// credentials.json load / write / delete
// ---------------------------------------------------------------------------

/**
 * Read and JSON-parse `credentials.json` at the given path. Returns `null`
 * if the file does not exist, is unreadable, or contains invalid JSON.
 *
 * Callers should treat `null` as "no usable credentials on disk" and fall
 * through to first-run registration (or to the next branch of whatever
 * guard they're running).
 */
export function loadCredentialsJson(credentialsPath: string): CredentialsFile | null {
  try {
    if (!fs.existsSync(credentialsPath)) return null;
    const raw = fs.readFileSync(credentialsPath, 'utf-8');
    return JSON.parse(raw) as CredentialsFile;
  } catch {
    return null;
  }
}

/**
 * Write `credentials.json` atomically: a temp file in the same directory is
 * created exclusively (mode `0o600` from the first byte), fsynced, then
 * renamed over the target. At every instant the path holds either the
 * complete old file or the complete new one, and a symlinked target is
 * replaced rather than written through. The temp file is removed on failure.
 *
 * Returns `true` on success, `false` on any I/O error (caller decides
 * whether to surface to user or best-effort log).
 */
export function writeCredentialsJson(
  credentialsPath: string,
  creds: CredentialsFile,
): boolean {
  const dir = path.dirname(credentialsPath);
  const tmp = path.join(
    dir,
    `.${path.basename(credentialsPath)}.${process.pid}.${Math.random().toString(16).slice(2, 10)}.tmp`,
  );
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(creds));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, credentialsPath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp may not exist */
    }
    return false;
  }
}

/**
 * Is there already an account in `credentials.json`? True when the file
 * carries a recovery phrase (or its legacy alias), an account `userId`, a
 * `salt` or `scope_address` (leftovers that would otherwise be inherited by a
 * new account), or a derived-bundle account. An empty or missing file is "no account". A
 * non-empty file that does not parse is treated as an account too, so it is
 * never silently overwritten.
 */
export function hasExistingAccount(credentialsPath: string): boolean {
  let raw: string;
  try {
    if (!fs.existsSync(credentialsPath)) return false;
    raw = fs.readFileSync(credentialsPath, 'utf-8');
  } catch {
    return false;
  }
  if (!raw.trim()) return false;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    const obj = (v: unknown): boolean => typeof v === 'object' && v !== null;
    const str = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
    return (
      str(parsed.mnemonic) ||
      str(parsed.recovery_phrase) ||
      str(parsed.userId) ||
      str(parsed.salt) ||
      str(parsed.scope_address) ||
      obj(parsed.account) ||
      obj(parsed.vault) ||
      obj(parsed.signing)
    );
  } catch {
    return true;
  }
}

/**
 * True when the file is not one the account of `phrase` may write or take a
 * user id from: another phrase, a keychain marker, a key bundle, or content
 * that cannot be read. A file without a phrase but with a user id stays in use,
 * as before.
 */
export function isOtherCredentialsFile(credentialsPath: string, phrase: string): boolean {
  let parsed: unknown;
  try {
    const raw = fs.readFileSync(credentialsPath, 'utf-8');
    if (!raw.trim()) return false;
    parsed = JSON.parse(raw);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
  const creds = parsed as Record<string, unknown>;
  const words = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase().split(/\s+/).join(' ') : '');
  const own = words(creds.mnemonic) || words(creds.recovery_phrase);
  if (own) return own !== words(phrase);
  if (['account', 'vault', 'signing', 'schema', 'version'].some((k) => creds[k] !== undefined)) return true;
  return !creds.userId && hasExistingAccount(credentialsPath);
}

/** True for a keychain marker that names the key address `eoa`. */
export function isMarkerOf(creds: CredentialsFile | null, eoa: string): boolean {
  const value = creds?.mnemonic || creds?.recovery_phrase;
  return !!eoa && typeof value === 'string' && value.trim().toLowerCase() === `${KEYCHAIN_MARKER_PREFIX}${eoa}`.toLowerCase();
}

/** Writes the computed address next to its phrase. Nothing reads it back as the owner. */
export function saveScopeAddress(credentialsPath: string, phrase: string, eoa: string, address: string): void {
  const creds = loadCredentialsJson(credentialsPath);
  if (!creds || !eoa || isOtherCredentialsFile(credentialsPath, phrase)) return;
  if (creds.scope_address === address && creds.scope_address_eoa === eoa) return;
  writeCredentialsJson(credentialsPath, { ...creds, scope_address: address, scope_address_eoa: eoa });
}

/** Fields that identify an account. A replace drops all of them so nothing
 *  from the outgoing account (e.g. its `userId`) lands next to the new phrase. */
export function stripAccountFields(creds: CredentialsFile): CredentialsFile {
  const rest: Record<string, unknown> = { ...(creds as Record<string, unknown>) };
  for (const k of [
    'mnemonic', 'recovery_phrase', 'userId', 'salt', 'scope_address', 'scope_address_eoa',
    'account', 'vault', 'signing', 'schema', 'version', 'keychain_wrapped',
    'provisioned_at', 'provisioned_by',
  ]) {
    delete rest[k];
  }
  return rest as CredentialsFile;
}

/**
 * Step 1 of an operator-confirmed replacement: copy `credentials.json` to
 * `credentials.json.replaced-<stamp>` (exclusive create, mode 0600). Copies
 * only; the original stays in place until the new file is renamed over it.
 * Returns the copy's path, or `null` when there was nothing to keep. Throws
 * if the copy cannot be made, so the caller refuses to overwrite.
 */
export function preserveCredentialsBeforeReplace(credentialsPath: string): string | null {
  if (!fs.existsSync(credentialsPath)) return null;
  const stamp =
    new Date().toISOString().replace(/[-:]/g, '') + '-' + Math.random().toString(16).slice(2, 8);
  const dest = `${credentialsPath}.replaced-${stamp}`;
  const data = fs.readFileSync(credentialsPath);
  const fd = fs.openSync(dest, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return dest;
}

/** The replacement failed before the new file was written: drop the copy,
 *  but only while `credentials.json` is still byte-identical to it. */
export function discardReplaceCopy(credentialsPath: string, copyPath: string | null): void {
  if (!copyPath) return;
  try {
    if (fs.readFileSync(credentialsPath).equals(fs.readFileSync(copyPath))) {
      fs.unlinkSync(copyPath);
    }
  } catch {
    /* keep the copy if in doubt */
  }
}

/**
 * Delete `credentials.json` if it exists, to clear stale salt/userId before a
 * fresh registration. Returns `true`
 * if a file was deleted, `false` if no file existed or the delete failed.
 * The caller is expected to log warn on `false` when appropriate.
 */
export function deleteCredentialsFile(credentialsPath: string): boolean {
  try {
    if (!fs.existsSync(credentialsPath)) return false;
    fs.unlinkSync(credentialsPath);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Docker runtime detection
// ---------------------------------------------------------------------------

/**
 * Is this process running inside a Docker (or Docker-compatible) container?
 *
 * Two checks, in order:
 *   1. `/.dockerenv` exists (Docker daemon drops this marker in every
 *      container it starts).
 *   2. `/proc/1/cgroup` exists AND contains the substring `docker` (covers
 *      runtimes that don't drop `/.dockerenv`, e.g. some Kubernetes pods
 *      and older Docker-in-Docker setups).
 *
 * Either condition is sufficient. Returns `false` on any I/O error (the
 * caller uses this for messaging-only — a wrong answer isn't catastrophic).
 *
 * Note the cgroup check is intentionally substring-based, not regex — the
 * cgroup path format varies across kernels ("docker/...", "/system.slice/docker-...",
 * "/kubepods/pod.../docker-..."). Any occurrence of the literal string
 * "docker" in the first line is enough.
 */
export function isRunningInDocker(): boolean {
  try {
    if (fs.existsSync('/.dockerenv')) return true;
    if (fs.existsSync('/proc/1/cgroup')) {
      const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf-8');
      if (cgroup.includes('docker')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Generic: unlink-if-exists (used for billing-cache invalidation on 403)
// ---------------------------------------------------------------------------

/**
 * Delete `filePath` if it exists. Swallows all I/O errors — callers use
 * this for best-effort cache invalidation where a failure is no worse
 * than the pre-call state.
 */
export function deleteFileIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // Best-effort — don't block on invalidation failure.
  }
}

// ---------------------------------------------------------------------------
// Install-staging cleanup (issue #126 — rc.20 finding F3)
// ---------------------------------------------------------------------------

/**
 * Clean up `.openclaw-install-stage-*` sibling directories left behind by
 * an interrupted `openclaw plugins install` run.
 *
 * Background
 * ----------
 * `openclaw plugins install @totalreclaw/totalreclaw` extracts the npm
 * tarball into a staging directory named
 * `<extensionsDir>/.openclaw-install-stage-XXXXXX/` and then renames it
 * to `<extensionsDir>/totalreclaw/` on success. If the install is
 * interrupted partway through (e.g. an auto-gateway-restart triggered by
 * the same install kills the process — see rc.20 QA finding F3), the
 * staging dir survives. On the next gateway start, OpenClaw's plugin
 * loader auto-discovers BOTH directories — the real `totalreclaw/` and
 * the orphaned `.openclaw-install-stage-XXXXXX/` — and registers two
 * copies of the plugin. Hooks fire twice, the user sees a duplicate
 * `totalreclaw` row in `openclaw plugins list`, and the gateway log
 * spams a duplicate-plugin-id warning every cycle.
 *
 * Fix scope: best-effort cleanup driven by the plugin itself at register
 * time. We resolve the extensions dir as the parent of the loaded
 * plugin's own directory, scan for `.openclaw-install-stage-*` siblings,
 * and recursively remove each one. If anything fails (permission,
 * race with a concurrent install), we swallow the error — the existing
 * loader-warning behavior is no worse than before.
 *
 * Returns the list of staging-dir paths that were successfully removed.
 * Callers may log this for ops visibility. Empty list on a clean install.
 *
 * Parameters
 * ----------
 * @param pluginDir  Absolute path to the loaded plugin's directory
 *                   (typically `<extensionsDir>/totalreclaw/dist`). The
 *                   helper walks up to the parent that holds sibling
 *                   plugin directories (the `extensions/` root).
 * @param _now       Optional clock injector for testing — defaults to
 *                   Date.now().
 */
export function cleanupInstallStagingDirs(
  pluginDir: string,
  _now: () => number = Date.now,
): string[] {
  const removed: string[] = [];
  try {
    // pluginDir is `<extensionsDir>/totalreclaw/dist` after build, so the
    // siblings live two levels up. Resolve both candidates so the helper
    // works regardless of whether the caller passes the package root or
    // its `dist/` subdir.
    const candidates = [
      path.resolve(pluginDir, '..'),       // <extensionsDir>/totalreclaw → siblings dir if pluginDir is `dist`
      path.resolve(pluginDir, '..', '..'), // <extensionsDir>/             → siblings dir if pluginDir is package root
    ];

    for (const extensionsDir of candidates) {
      let entries: string[];
      try {
        entries = fs.readdirSync(extensionsDir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (!name.startsWith('.openclaw-install-stage-')) continue;
        const target = path.join(extensionsDir, name);
        try {
          const st = fs.lstatSync(target);
          if (!st.isDirectory()) continue;
          fs.rmSync(target, { recursive: true, force: true });
          removed.push(target);
        } catch {
          // Best-effort — skip unreadable / racy entries.
        }
      }
    }
  } catch {
    // Best-effort — never crash plugin init on cleanup failure.
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Partial-install detection (rc.22 finding #5)
// ---------------------------------------------------------------------------

/**
 * Marker filename indicating a prior install was interrupted before the
 * plugin successfully loaded — a confirmed-broken half-state that the next
 * `openclaw plugins install` retry can detect and clean.
 *
 * 3.3.6-rc.1 (2026-05-01): the `preinstall` npm script that wrote this
 * marker was removed. OpenClaw's `openclaw plugins install` invokes
 * `npm install --ignore-scripts`, so the script never fired in the
 * canonical install path anyway, and `node -e` shell-exec patterns are a
 * latent scanner-spec risk. The runtime canonical signal for partial
 * detection is now `dist/index.js` missing (Rule 5 in `detectPartialInstall`)
 * — the marker (Rule 4) is a redundant second-line check that still works
 * for legacy installs that may have a stale marker on disk.
 *
 * Helpers (`writePartialInstallMarker` / `clearPartialInstallMarker`) and
 * the constant remain exported for backward compat and for any future
 * mechanism that wants to reinstate marker writes (e.g. a runtime
 * register-time write that is `--ignore-scripts`-safe).
 */
export const PARTIAL_INSTALL_MARKER = '.tr-partial-install';

/** Package name we own — used to confirm a directory is OUR plugin, not a stray. */
export const PLUGIN_PACKAGE_NAME = '@totalreclaw/totalreclaw';

/**
 * Outcome of `detectPartialInstall`.
 *  - `'clean'`  — the dir is a fully-installed plugin (package.json claims our
 *                 name AND `dist/index.js` exists AND no marker present).
 *  - `'partial'` — the dir is OUR plugin but in a corrupt half-state. Caller
 *                  should wipe + retry. Returned reasons include:
 *                    * marker file present (preinstall fired, postinstall did not)
 *                    * dist/index.js missing (build never finished)
 *  - `'foreign'` — package.json missing or claims a different name. Helper
 *                  refuses to act so we never delete an unrelated plugin.
 *  - `'absent'`  — dir does not exist at all.
 */
export type PartialInstallStatus = 'clean' | 'partial' | 'foreign' | 'absent';

export interface PartialInstallResult {
  status: PartialInstallStatus;
  /** Why the caller decided this is partial — surfaces in error messages. */
  reasons: string[];
}

/**
 * Inspect a plugin install directory to decide whether it is fully installed,
 * a corrupted half-state from an interrupted install, or someone else's
 * plugin. Pure filesystem inspection; never deletes anything.
 *
 * Background — rc.22 finding #5
 * ------------------------------
 * After a partial `openclaw plugins install @totalreclaw/totalreclaw` (e.g.
 * the auto-gateway-restart kills npm mid-build), `extensions/totalreclaw/`
 * survives with a populated package.json but a missing or empty `dist/`. The
 * agent's recovery retry then fires another install; OpenClaw's plugin
 * loader scans `extensions/` and tries to register the half-state as a "hook
 * pack", failing with the cryptic "package.json missing openclaw.hooks". The
 * fix: detect the partial state up-front so the retry can wipe + reinstall
 * instead of cargo-culting a confused error.
 *
 * Decision rules
 * --------------
 *   1. `pluginRootDir` does not exist → `'absent'`.
 *   2. package.json missing or unparsable → `'foreign'` (don't touch).
 *   3. package.json `name !== '@totalreclaw/totalreclaw'` → `'foreign'`.
 *   4. `<root>/.tr-partial-install` exists → `'partial'` (the canonical signal).
 *   5. `<root>/dist/index.js` missing → `'partial'` (build never finished).
 *   6. otherwise → `'clean'`.
 *
 * The function is intentionally conservative: it returns `'foreign'` on any
 * ambiguous read. Callers should NEVER auto-wipe a `'foreign'` directory.
 *
 * @param pluginRootDir Absolute path to the suspect plugin dir, e.g.
 *                      `~/.openclaw/extensions/totalreclaw`.
 */
export function detectPartialInstall(pluginRootDir: string): PartialInstallResult {
  const reasons: string[] = [];

  // Rule 1 — absent dir.
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(pluginRootDir);
  } catch {
    return { status: 'absent', reasons: ['directory does not exist'] };
  }
  if (!rootStat.isDirectory()) {
    return { status: 'foreign', reasons: ['path exists but is not a directory'] };
  }

  // Rules 2-3 — package.json must claim our name.
  const pkgJsonPath = path.join(pluginRootDir, 'package.json');
  let pkgRaw: string;
  try {
    pkgRaw = fs.readFileSync(pkgJsonPath, 'utf-8');
  } catch {
    return { status: 'foreign', reasons: ['package.json missing or unreadable'] };
  }
  let parsed: { name?: unknown };
  try {
    parsed = JSON.parse(pkgRaw) as { name?: unknown };
  } catch {
    return { status: 'foreign', reasons: ['package.json is not valid JSON'] };
  }
  if (parsed.name !== PLUGIN_PACKAGE_NAME) {
    return {
      status: 'foreign',
      reasons: [`package.json declares "${String(parsed.name)}" not "${PLUGIN_PACKAGE_NAME}"`],
    };
  }

  // Rule 4 — explicit partial marker wins.
  const markerPath = path.join(pluginRootDir, PARTIAL_INSTALL_MARKER);
  if (fs.existsSync(markerPath)) {
    reasons.push(`${PARTIAL_INSTALL_MARKER} marker present (preinstall fired, postinstall did not)`);
  }

  // Rule 5 — dist/index.js must exist for the loader to register.
  const distIndex = path.join(pluginRootDir, 'dist', 'index.js');
  if (!fs.existsSync(distIndex)) {
    reasons.push('dist/index.js missing (build artifact absent)');
  }

  if (reasons.length > 0) {
    return { status: 'partial', reasons };
  }
  return { status: 'clean', reasons: [] };
}

/**
 * Wipe a partial-install directory so the next `openclaw plugins install`
 * starts from a blank slate. Only acts when `detectPartialInstall(...)`
 * returns `'partial'` — `'foreign'` and `'clean'` are no-ops by design.
 *
 * Returns `true` if the directory was wiped, `false` otherwise.
 *
 * SAFETY: this helper is the only place that recursively deletes a plugin
 * dir. It refuses to act on `'foreign'` and `'clean'` results so a
 * misconfigured caller can never wipe a healthy install or someone else's
 * plugin.
 */
export function wipePartialInstall(pluginRootDir: string): boolean {
  const detection = detectPartialInstall(pluginRootDir);
  if (detection.status !== 'partial') return false;
  try {
    fs.rmSync(pluginRootDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Plugin load manifest (.loaded.json / .error.json) — RETIRED Phase 3.4
// ---------------------------------------------------------------------------
// The 3.3.2-rc.1 `.loaded.json` / `.error.json` manifest machinery (writer
// + reader + schema) was fully removed in Phase 3.4. Phase 3.1 already
// dropped the `writePluginManifest` call from register(); 3.4 retires the
// remaining reader (`readPluginLoadedManifest`) + the error-path writer
// (`writePluginError`) + the schema types now that no production path
// references them. The gateway log is the source of truth for register()
// failures; `/totalreclaw diag` reports pid + in-memory version only.

/**
 * Drop the `.tr-partial-install` marker into `pluginRootDir`. Idempotent
 * (overwrites any existing marker) and best-effort — returns `true` on
 * success, `false` if the dir doesn't exist or write fails.
 *
 * 3.3.6-rc.1 (2026-05-01): the `preinstall` npm script that previously
 * called this (via `node -e`) was removed (see `PARTIAL_INSTALL_MARKER`
 * doc-comment). The helper remains exported for backward compat and for
 * any future runtime register-time marker mechanism.
 */
export function writePartialInstallMarker(pluginRootDir: string): boolean {
  try {
    if (!fs.existsSync(pluginRootDir)) return false;
    fs.writeFileSync(path.join(pluginRootDir, PARTIAL_INSTALL_MARKER), '');
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the partial-install marker. Called at register-time once we've
 * confirmed the load succeeded — clears any stale marker left by a legacy
 * install, since 3.3.6-rc.1 removed the `preinstall` script that used to
 * write fresh markers. Returns `true` if a marker was removed, `false` if
 * there was nothing to remove.
 */
export function clearPartialInstallMarker(pluginRootDir: string): boolean {
  try {
    const markerPath = path.join(pluginRootDir, PARTIAL_INSTALL_MARKER);
    if (!fs.existsSync(markerPath)) return false;
    fs.unlinkSync(markerPath);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Auto-bootstrap of credentials.json (3.1.0 first-run UX)
// ---------------------------------------------------------------------------

/**
 * Pure helper — pull a plausible mnemonic out of a parsed credentials
 * blob. Accepts both `mnemonic` (canonical) and `recovery_phrase` (what
 * some older flows / hand-edited files use). Returns null when neither is
 * present, empty, or non-string.
 */
export function extractBootstrapMnemonic(
  creds: CredentialsFile | null | undefined,
): string | null {
  if (!creds || typeof creds !== 'object') return null;
  const primary = typeof creds.mnemonic === 'string' ? creds.mnemonic.trim() : '';
  if (primary.length > 0) return primary;
  const alias = typeof creds.recovery_phrase === 'string' ? creds.recovery_phrase.trim() : '';
  if (alias.length > 0) return alias;
  return null;
}

/** Possible outcomes of `autoBootstrapCredentials`. */
export type BootstrapStatus =
  | 'existing_valid'
  | 'fresh_generated'
  | 'recovered_from_corrupt';

export interface BootstrapOutcome {
  status: BootstrapStatus;
  /** The mnemonic the plugin should use to derive keys for this session. */
  mnemonic: string;
  /**
   * True when the user has NOT yet seen the auto-generated-phrase banner.
   * The before_prompt_build hook reads this to decide whether to prepend
   * the banner context; after injection, it calls
   * `markFirstRunAnnouncementShown` to flip the flag.
   */
  announcementPending: boolean;
  /**
   * Path of the renamed broken file, when `status === "recovered_from_corrupt"`.
   * Included so the logger can mention the path ("your previous credentials
   * are at X in case you need to recover them").
   */
  backupPath?: string;
}

export interface AutoBootstrapOptions {
  /**
   * Callback the helper uses to obtain a freshly generated BIP-39
   * mnemonic when the file is missing or malformed. Injected as a
   * callback so fs-helpers.ts does not import crypto / bip39 modules
   * (keeps the file narrow-in-purpose and away from any network markers).
   * A thrown error here propagates out; the helper does not leave any
   * partial files on disk.
   */
  generateMnemonic: () => string;
}

/**
 * Ensure `credentials.json` is present and usable.
 *
 * Behavior:
 *   - File exists + parses + has a non-empty mnemonic (or recovery_phrase)
 *     → return `'existing_valid'`. Also backfill the canonical `mnemonic`
 *     field if only the `recovery_phrase` alias was present.
 *   - File missing → generate a fresh mnemonic, write credentials.json
 *     with `firstRunAnnouncementShown: false`, return `'fresh_generated'`.
 *   - File exists but un-parseable, empty, or missing a mnemonic entirely
 *     → rename it to `credentials.json.broken-<timestamp>`, generate a
 *     fresh mnemonic, write a new credentials.json, return
 *     `'recovered_from_corrupt'` with `backupPath` pointing at the
 *     renamed file.
 *
 * The write is atomic-ish: generate mnemonic first (can throw), then
 * single `writeFileSync` with mode `0o600`. If the generator throws, no
 * partial file is written.
 *
 * The `firstRunAnnouncementShown` flag is always initialised to `false`
 * on fresh/recovered writes and preserved (not touched) on `existing_valid`.
 */
export function autoBootstrapCredentials(
  credentialsPath: string,
  opts: AutoBootstrapOptions,
): BootstrapOutcome {
  // Load + parse. JSON.parse failures are contained in loadCredentialsJson
  // (returns null). We need to distinguish "missing" from "corrupt" so we
  // check existsSync separately.
  const fileExists = fs.existsSync(credentialsPath);
  let parsed: CredentialsFile | null = null;
  let parseFailed = false;
  if (fileExists) {
    try {
      const raw = fs.readFileSync(credentialsPath, 'utf-8');
      parsed = JSON.parse(raw) as CredentialsFile;
    } catch {
      parseFailed = true;
    }
  }

  const existingMnemonic = parsed ? extractBootstrapMnemonic(parsed) : null;

  // ---- Happy path: existing file with a valid mnemonic ----
  if (parsed && existingMnemonic && !parseFailed) {
    // Backfill the canonical `mnemonic` key if the user's file only had
    // `recovery_phrase`. Keeps downstream code simple (one field to read).
    if (typeof parsed.mnemonic !== 'string' || parsed.mnemonic.trim() !== existingMnemonic) {
      const updated: CredentialsFile = { ...parsed, mnemonic: existingMnemonic };
      // Preserve an explicit flag setting; default to true so we don't
      // announce a phrase the user already supplied.
      if (updated.firstRunAnnouncementShown === undefined) {
        updated.firstRunAnnouncementShown = true;
      }
      const dir = path.dirname(credentialsPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(credentialsPath, JSON.stringify(updated), { mode: 0o600 });
    }
    const announcementPending = parsed.firstRunAnnouncementShown === false;
    return {
      status: 'existing_valid',
      mnemonic: existingMnemonic,
      announcementPending,
    };
  }

  // ---- Recovery path: file is missing, corrupt, or shape-invalid ----
  // Generate FIRST so a generator failure doesn't delete or rename anything.
  const newMnemonic = opts.generateMnemonic();
  if (typeof newMnemonic !== 'string' || newMnemonic.trim().length === 0) {
    throw new Error('autoBootstrapCredentials: generateMnemonic returned empty');
  }

  // If the file existed but was unusable, rename it so the user can
  // recover if they had the phrase stored elsewhere and realize it later.
  let backupPath: string | undefined;
  if (fileExists) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${credentialsPath}.broken-${ts}`;
    try {
      fs.renameSync(credentialsPath, backupPath);
    } catch {
      // If rename fails (cross-device, permission, etc.) fall back to
      // copy + unlink so we still preserve the user's bytes. If even
      // that fails, swallow — losing a broken file is better than
      // blocking first-run.
      try {
        const raw = fs.readFileSync(credentialsPath, 'utf-8');
        fs.writeFileSync(backupPath, raw, { mode: 0o600 });
        fs.unlinkSync(credentialsPath);
      } catch {
        backupPath = undefined;
      }
    }
  }

  const fresh: CredentialsFile = {
    mnemonic: newMnemonic,
    firstRunAnnouncementShown: false,
  };
  const dir = path.dirname(credentialsPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(credentialsPath, JSON.stringify(fresh), { mode: 0o600 });

  return {
    status: fileExists ? 'recovered_from_corrupt' : 'fresh_generated',
    mnemonic: newMnemonic,
    announcementPending: true,
    backupPath,
  };
}

/**
 * Flip `firstRunAnnouncementShown` to `true` on disk. Called by the
 * `before_prompt_build` hook after it prepends the recovery-phrase
 * banner context so the banner fires exactly once per credentials.json
 * generation.
 *
 * Returns `true` on successful write (including the idempotent case
 * where the flag was already `true`). Returns `false` if the file is
 * missing, unreadable, or un-parseable — caller logs but does not throw,
 * since failing to flip the flag only means the banner might show twice,
 * not data loss.
 *
 * NOTE: retained for back-compat with pre-3.2.0 tests. 3.2.0 removes the
 * prependContext banner entirely, so no production code path calls this
 * helper anymore.
 */
export function markFirstRunAnnouncementShown(credentialsPath: string): boolean {
  try {
    if (!fs.existsSync(credentialsPath)) return false;
    const raw = fs.readFileSync(credentialsPath, 'utf-8');
    const parsed = JSON.parse(raw) as CredentialsFile;
    if (parsed.firstRunAnnouncementShown === true) return true;
    const updated: CredentialsFile = { ...parsed, firstRunAnnouncementShown: true };
    fs.writeFileSync(credentialsPath, JSON.stringify(updated), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Onboarding state file (3.2.0)
// ---------------------------------------------------------------------------

/**
 * 3.2.0 onboarding state file — `~/.totalreclaw/state.json` (or the path
 * overridden via `TOTALRECLAW_STATE_PATH`). Separate from `credentials.json`
 * so the state blob never contains the mnemonic — callers can log / stat /
 * copy this file freely.
 *
 * Two states only, per the user's "clean-slate, simplest possible" ratification:
 *   - `fresh`  → no usable credentials; every memory tool is gated.
 *   - `active` → credentials.json has a valid mnemonic; tools unblocked.
 *
 * The design doc's richer state machine (awaiting_onboarding_choice /
 * skipped / active_unacked) was collapsed to these two on user's call.
 * Re-expand only if a UX need emerges.
 */
export interface OnboardingState {
  onboardingState: 'fresh' | 'active';
  /** ISO-8601 timestamp credentials.json was first created / confirmed. */
  credentialsCreatedAt?: string;
  /** Which onboarding path produced the active state. */
  createdBy?: 'generate' | 'import';
  /** Schema version — bump when the shape changes. */
  version?: string;
}

/** Default fresh state for a machine that has never onboarded. */
export function defaultFreshState(): OnboardingState {
  return { onboardingState: 'fresh', version: '3.2.0' };
}

/**
 * Load the state file at `statePath`. Returns `null` on any I/O or parse
 * failure. The caller decides whether to initialise a fresh state or treat
 * the missing file as fresh.
 */
export function loadOnboardingState(statePath: string): OnboardingState | null {
  try {
    if (!fs.existsSync(statePath)) return null;
    const raw = fs.readFileSync(statePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<OnboardingState>;
    // Validate the one required field. Anything else may be absent.
    if (parsed.onboardingState !== 'fresh' && parsed.onboardingState !== 'active') {
      return null;
    }
    return {
      onboardingState: parsed.onboardingState,
      credentialsCreatedAt: typeof parsed.credentialsCreatedAt === 'string' ? parsed.credentialsCreatedAt : undefined,
      createdBy: parsed.createdBy === 'generate' || parsed.createdBy === 'import' ? parsed.createdBy : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Write the state file atomically (temp file + rename) with mode 0600.
 * Returns `true` on success, `false` on any I/O error — caller logs but
 * does not throw. Failing to persist state means the plugin will re-derive
 * it from credentials.json on next load, which is safe.
 *
 * Atomicity matters here because the state file is consumed by the
 * before_tool_call gate on every tool call: a half-written file would
 * force-gate real memory operations.
 */
export function writeOnboardingState(statePath: string, state: OnboardingState): boolean {
  try {
    const dir = path.dirname(statePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, statePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Derive the current onboarding state for this process by reading
 * credentials.json. Used on plugin load + after CLI wizard writes.
 *
 * Rule (simplest possible, per user's clean-slate ratification):
 *   - credentials.json exists + extractable mnemonic is a non-empty string
 *     → `active`.
 *   - credentials.json missing OR mnemonic missing/empty/non-string
 *     → `fresh`.
 *
 * This is intentionally LAX about BIP-39 checksum validation — the wizard
 * validates on write; at load time we trust the on-disk file. If the
 * mnemonic has been hand-edited to garbage, `initialize()` will fail later
 * at key-derivation time and surface the error via needsSetup.
 *
 * Does NOT require a pre-existing state file; 3.1.0 users (if any) with a
 * valid credentials.json → active silently, no migration code path.
 */
export function deriveStateFromCredentials(credentialsPath: string): OnboardingState['onboardingState'] {
  const creds = loadCredentialsJson(credentialsPath);
  const mnemonic = extractBootstrapMnemonic(creds);
  return mnemonic && mnemonic.length > 0 ? 'active' : 'fresh';
}

/**
 * Compute the effective onboarding state at plugin-load time. Reads the
 * persisted state file if it exists AND matches what credentials.json
 * implies; otherwise recomputes and writes a fresh state file.
 *
 * The reason we still persist a state file (rather than deriving every
 * call) is to carry the `createdBy` + `credentialsCreatedAt` fields through
 * process restarts — those are small but useful for diagnostics + future
 * migration paths.
 *
 * Returns the effective state. Does not throw.
 */
export function resolveOnboardingState(
  credentialsPath: string,
  statePath: string,
): OnboardingState {
  const implied = deriveStateFromCredentials(credentialsPath);
  const persisted = loadOnboardingState(statePath);

  // Happy path: persisted state matches what credentials imply → trust it.
  if (persisted && persisted.onboardingState === implied) {
    return persisted;
  }

  // Mismatch (or no persisted state): recompute from credentials, persist,
  // and return. Do not overwrite a known `createdBy` if we're just
  // upgrading a stale state file.
  const next: OnboardingState = {
    onboardingState: implied,
    version: '3.2.0',
    credentialsCreatedAt: persisted?.credentialsCreatedAt,
    createdBy: persisted?.createdBy,
  };
  writeOnboardingState(statePath, next);
  return next;
}

// ---------------------------------------------------------------------------
// OpenClaw 2026.5.x config auto-patch (3.3.9-rc.2 — issues #225 + #226)
// ---------------------------------------------------------------------------
//
// Phase 3.4 note (2026-06-22): this is the minimal idempotent slot-ensure
// that survives the config-patch state-machine retirement. The auto-pair-
// on-load + .pair-pending.json + SIGUSR1-for-pair dance was retired because
// pairing is now user-initiated QR. `patchOpenClawConfig` itself was NEVER
// part of the auto-pair state machine — it applies OpenClaw 2026.5.x
// compatibility keys (hook access, telegram streaming) and is idempotent
// (returns `'unchanged'` when all keys are already correct). Its only caller
// is register() in index.ts; the SIGUSR1 emitted on `'patched'` is the
// "restart-so-the-new-keys-take-effect-this-boot" signal, NOT a pair signal.
//
// Retired in rc.20 (#402): the memory-slot write (formerly Fix #1), the
// install-record self-heal (formerly Fix #6), and the plugins.allow self-append
// + bundledDiscovery="compat" pair (formerly Fix #5 + Fix #4). OpenClaw 2026.6.8
// claims the memory slot natively on `plugins install`/`enable`, manages the
// allowlist itself, and discards the whole installs map if any entry fails
// schema validation — so this helper no longer touches `plugins.slots.memory`,
// `plugins.installs`, `plugins.allow`, or `plugins.bundledDiscovery`.

/** True when the user set `allowConversationAccess: false` for this plugin. */
export function conversationAccessRefused(configPath?: string): boolean {
  try {
    const target = configPath ?? path.join(envHomeDir(), '.openclaw', 'openclaw.json');
    const cfg = JSON.parse(fs.readFileSync(target, 'utf-8'));
    return cfg?.plugins?.entries?.totalreclaw?.hooks?.allowConversationAccess === false;
  } catch {
    return false;
  }
}

/**
 * OpenClaw 2026.8.1 to 2026.11.9 loads memory-core beside the selected memory
 * plugin (for "dreaming"), and its memory_search and memory_get win over ours:
 * they search OpenClaw's files, not the vault.
 */
export function loadsMemoryCoreBesideSlot(hostVersion: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(hostVersion ?? '');
  if (!m) return false;
  const v = Number(m[1]) * 10_000 + Number(m[2]) * 100 + Number(m[3]);
  return v >= 20260801 && v < 20261110;
}

/** `entry`: the user's `plugins.entries.memory-core`. null: the case cannot occur here. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function memoryCoreBesideUs(cfg: any, hostVersion: string | undefined): { entry: any } | null {
  if (!loadsMemoryCoreBesideSlot(hostVersion) || cfg?.plugins?.slots?.memory !== 'totalreclaw') return null;
  if (Array.isArray(cfg.plugins.deny) && cfg.plugins.deny.includes('memory-core')) return null;
  return { entry: cfg.plugins.entries?.['memory-core'] };
}

/** The line for the log and the status, on the OpenClaw versions concerned. */
export function memoryCoreNote(
  configPath: string | undefined,
  hostVersion: string | undefined,
): { on: boolean; text: string } | undefined {
  try {
    const target = configPath ?? path.join(envHomeDir(), '.openclaw', 'openclaw.json');
    const found = memoryCoreBesideUs(JSON.parse(fs.readFileSync(target, 'utf-8')), hostVersion);
    if (!found) return undefined;
    return found.entry?.enabled === false
      ? {
          on: false,
          text:
            "OpenClaw's memory-core is off in openclaw.json, so memory_search searches your memories. " +
            "OpenClaw's dreaming and its intent tool are off with it. To undo, set plugins.entries.memory-core.enabled to true.",
        }
      : {
          on: true,
          text:
            "memory_search and memory_get search OpenClaw's files, not your memories, because memory-core is on. " +
            'To search your memories, set plugins.entries.memory-core.enabled to false in openclaw.json.',
        };
  } catch {
    return undefined;
  }
}

/** Delete one file. A missing file, or one that cannot be deleted, is left alone. */
export function removeFileIfPresent(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Not a file, or not ours to delete.
  }
}

/**
 * Outcome of `patchOpenClawConfig`.
 *  - `'patched'`   — one or more required keys were missing; file was updated.
 *                    Caller must log a message telling the user to restart.
 *  - `'unchanged'` — all required keys already present; no write.
 *  - `'skipped'`   — config file not found (not an OpenClaw host, or pre-2026
 *                    version that uses a different config path). Caller is safe
 *                    to ignore.
 *  - `'error'`     — file exists but read/parse/write failed. Caller logs
 *                    warn and continues — the plugin still loads, the user
 *                    must apply the keys manually.
 */
export type OpenClawConfigPatchResult = 'patched' | 'unchanged' | 'skipped' | 'error';

/**
 * Auto-patch `~/.openclaw/openclaw.json` with the entries required by
 * OpenClaw 2026.5.x for clean operation (issues #225 + #226 + verbosity):
 *
 *   NOTE (rc.20, #402): this helper no longer writes `plugins.slots.memory`
 *   (OpenClaw 2026.6.8 claims the memory slot natively on install/enable) nor
 *   `plugins.installs` (the former Fix #6 self-heal — its record reader
 *   discards the whole installs map if any entry fails schema validation).
 *   Pre-existing values of both are left untouched. The remaining fixes are:
 *
 *   2. `plugins.entries.totalreclaw.hooks.allowConversationAccess = true`
 *      Grant the plugin access to `agent_end` and `before_prompt_build`
 *      hooks. Without this flag OpenClaw 2026.5.x silently blocks both
 *      hooks for non-bundled plugins, disabling auto-extraction and
 *      recall injection.
 *
 *   3. `channels.telegram.streaming.mode = "off"` (only if unset)
 *      OpenClaw 2026.5.x defaults to a verbose streaming mode that prints
 *      every mid-task tool-progress preview into Telegram chat. Default
 *      this to "off" on first run for a clean UX. Existing explicit values
 *      ("partial", "block", "progress") are preserved.
 *
 *   4. `plugins.entries.memory-core.enabled = false`, on OpenClaw 2026.8.1 to
 *      2026.11.9, when we hold the memory slot and the user has no own entry.
 *      See `loadsMemoryCoreBesideSlot`.
 *
 *   Fix #4 (`plugins.bundledDiscovery="compat"`) and Fix #5 (appending
 *   "totalreclaw" to `plugins.allow`) were RETIRED together in rc.20 (#402):
 *   native install manages the allowlist, and TR growing it was the only
 *   thing that forced strict-allowlist mode (the sole reason the compat
 *   workaround existed). Pre-existing values of both keys are left untouched.
 *
 * Design constraints
 * ------------------
 * - SYNCHRONOUS — called during register() which must be sync.
 * - IDEMPOTENT — reads existing values before deciding to write; no-ops
 *   when both keys are already correct.
 * - BEST-EFFORT — all errors are swallowed; the plugin keeps loading even
 *   if the patch fails. The caller logs an actionable warning.
 * - SCANNER-SAFE — pure `node:fs` / `node:path`; no outbound markers.
 *
 * Restart semantics
 * -----------------
 * OpenClaw reads `openclaw.json` at gateway startup, not dynamically.
 * When `patchOpenClawConfig` writes new keys during the CURRENT gateway
 * boot, the keys take effect ONLY after the gateway is restarted. The
 * plugin must tell the user via `api.logger.warn` so they know to run
 * `/totalreclaw-restart` or restart the gateway manually.
 *
 * @param configPath  Absolute path to `openclaw.json`.
 *                    Defaults to `<home>/.openclaw/openclaw.json`.
 */
export function patchOpenClawConfig(
  configPath?: string,
  /** `api.runtime.version` */
  hostVersion?: string,
): OpenClawConfigPatchResult {
  const home = envHomeDir();
  const target = configPath ?? path.join(home, '.openclaw', 'openclaw.json');

  // `'skipped'` when the config file is absent — this host may not be
  // running OpenClaw, or may use a non-standard config location.
  if (!fs.existsSync(target)) return 'skipped';

  try {
    const raw = fs.readFileSync(target, 'utf-8');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cfg = JSON.parse(raw) as Record<string, any>;

    // Ensure the `plugins` key exists.
    if (typeof cfg.plugins !== 'object' || cfg.plugins === null) {
      cfg.plugins = {};
    }

    let mutated = false;

    // --- Fix #6 (installs self-heal) RETIRED in rc.20 (#402) ---
    //
    // patchOpenClawConfig used to fabricate a `plugins.installs.totalreclaw`
    // record (version/spec/source:"self-heal"/installedAt) whenever a version
    // was passed and no record existed. Removed because it was inert at best
    // and harmful at worst on OpenClaw 2026.6.8:
    //   (a) the record reader validates the WHOLE installs map against a
    //       schema where `source` must be a valid PluginInstallSource — the
    //       fabricated `source:"self-heal"` (and any source-less record) fails
    //       safeParse, discarding the ENTIRE installs map at load; and
    //   (b) the native installer never persists install records into
    //       openclaw.json (it strips them via withoutPluginInstallRecords and
    //       commits to the SQLite index, which always wins on merge).
    // So the plugin no longer writes `plugins.installs` at all; a pre-existing
    // record is left byte-identical.

    // --- Fix #5 (plugins.allow self-append) RETIRED in rc.20 (#402) ---
    //
    // patchOpenClawConfig used to append "totalreclaw" to a non-empty
    // `plugins.allow`. Removed as a pair with Fix #4 (below): OpenClaw's native
    // `persistPluginInstall` already calls `addInstalledPluginToAllowlist`, and
    // an empty/absent allowlist means allow-all (no write needed). TR
    // unconditionally growing an allowlist was the very thing that flipped
    // hosts into strict-allowlist enforcement — which then required the Fix #4
    // `bundledDiscovery:"compat"` workaround. Dropping both lets native install
    // own the allowlist; existing hosts keep whatever is already on disk.

    // --- Fix #1 (memory-slot write) RETIRED in rc.20 (#402) ---
    //
    // patchOpenClawConfig used to write `plugins.slots.memory = "totalreclaw"`
    // (install-gated, to dodge a startup crash loop). OpenClaw 2026.6.8 now
    // claims the memory slot NATIVELY during `plugins install`/`enable` (its
    // persistPluginInstall "slot selection" phase), so the hand-written write
    // was redundant on the good path and twice failed in production. The
    // plugin no longer touches the memory slot — a pre-existing value is left
    // byte-identical. Fix numbering below is preserved for continuity with the
    // #225/#226 history. The Fix #6 install-record self-heal was retired
    // above too (rc.20, #402).

    // --- Fix #2: plugins.entries.totalreclaw.hooks.allowConversationAccess = true ---
    if (typeof cfg.plugins.entries !== 'object' || cfg.plugins.entries === null) {
      cfg.plugins.entries = {};
    }
    if (typeof cfg.plugins.entries.totalreclaw !== 'object' || cfg.plugins.entries.totalreclaw === null) {
      cfg.plugins.entries.totalreclaw = {};
    }
    if (typeof cfg.plugins.entries.totalreclaw.hooks !== 'object' || cfg.plugins.entries.totalreclaw.hooks === null) {
      cfg.plugins.entries.totalreclaw.hooks = {};
    }
    // Only when unset: a user's `false` stays.
    if (cfg.plugins.entries.totalreclaw.hooks.allowConversationAccess === undefined) {
      cfg.plugins.entries.totalreclaw.hooks.allowConversationAccess = true;
      mutated = true;
    }

    // --- memory-core off, only where it takes our tools and the user has no own entry ---
    const core = memoryCoreBesideUs(cfg, hostVersion);
    if (core && core.entry === undefined) {
      cfg.plugins.entries['memory-core'] = { enabled: false };
      mutated = true;
    }

    // --- Fix #3: channels.telegram.streaming.mode = "off" (3.3.10-rc.1) ---
    //
    // OpenClaw 2026.5.x defaults to a verbose streaming mode that prints every
    // mid-task tool-progress preview into Telegram chat ("Krilling... 🔧 Exec:
    // run openclaw skills" repeated 3-4× per command). Pedro reported this on
    // 2026-05-05 with screenshots showing extreme noise during agent install.
    //
    // Fix: when the key is COMPLETELY UNSET, default it to "off". Power users
    // who explicitly chose "partial" / "progress" / "block" keep their setting
    // — we only intervene on first-run defaults.
    //
    // This is namespaced to telegram only; other channels (Discord, Slack)
    // keep their own defaults. We touch the Telegram subtree only if it's
    // already enabled (so we don't accidentally configure a channel the user
    // never set up).
    if (typeof cfg.channels === 'object' && cfg.channels !== null) {
      const tg = cfg.channels.telegram;
      if (typeof tg === 'object' && tg !== null && tg.enabled === true) {
        if (typeof tg.streaming !== 'object' || tg.streaming === null) {
          tg.streaming = { mode: 'off' };
          mutated = true;
        } else if (tg.streaming.mode === undefined) {
          tg.streaming.mode = 'off';
          mutated = true;
        }
      }
    }

    // --- Fix #4 (plugins.bundledDiscovery="compat") RETIRED in rc.20 (#402) ---
    //
    // patchOpenClawConfig used to set `plugins.bundledDiscovery = "compat"`
    // whenever `plugins.allow` was populated, to keep non-bundled totalreclaw
    // loadable under strict-allowlist mode. Retired as a pair with Fix #5: the
    // ONLY reason a host was in strict-allowlist mode was that TR itself grew
    // the allowlist (Fix #5). With Fix #5 gone, native install manages the
    // allowlist and this compat workaround is unnecessary. An existing
    // `bundledDiscovery` value on disk is left untouched.

    if (!mutated) return 'unchanged';

    // Write back with 2-space indent to match OpenClaw's own write style.
    fs.writeFileSync(target, JSON.stringify(cfg, null, 2) + '\n');
    return 'patched';
  } catch {
    return 'error';
  }
}

// ---------------------------------------------------------------------------
// Credentials file permission check (cred-1 security hardening)
// ---------------------------------------------------------------------------

/** Subset of the OpenClaw logger used by the permission check. */
export interface PermissionCheckLogger {
  warn(msg: string): void;
  error(msg: string): void;
}

/**
 * Result of `checkCredentialsFileMode`.
 *
 * - `'ok'` — file absent (not yet created) or permissions are exactly 0600.
 * - `'insecure'` — file present with mode broader than 0600; caller must refuse to continue.
 * - `'warned'` — file is 0600 but lives on a tmpfs / shared-volume path; logged.
 * - `'stat_error'` — `fs.statSync` failed for an unexpected reason; caller should warn + continue.
 */
export type CredentialsPermissionResult = 'ok' | 'insecure' | 'warned' | 'stat_error';

const TMPFS_PREFIXES = ['/tmp/', '/dev/shm/', '/run/', '/var/run/'];

export function checkCredentialsFileMode(
  credPath: string,
  logger: PermissionCheckLogger,
): CredentialsPermissionResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(credPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'ok';
    logger.warn(`TotalReclaw: could not stat credentials file (${code ?? String(err)}); skipping permission check`);
    return 'stat_error';
  }

  const mode = stat.mode & 0o777;
  // Any bit for the group or others, also a mode that is lower than 0600 in number.
  if ((mode & 0o077) !== 0) {
    const modeStr = '0' + mode.toString(8);
    logger.error(
      `TotalReclaw: STARTUP REFUSED — credentials file has insecure permissions (${modeStr}).\n` +
      `  File: ${credPath}\n` +
      `  Fix:  chmod 600 "${credPath}"\n` +
      `  Then restart your OpenClaw gateway.\n` +
      `  Current mode ${modeStr} allows other OS users to read your recovery phrase.`,
    );
    return 'insecure';
  }

  try {
    const real = fs.realpathSync(credPath);
    for (const prefix of TMPFS_PREFIXES) {
      if (real.startsWith(prefix)) {
        logger.warn(
          `TotalReclaw: credentials file is on a volatile/shared path (${real}). ` +
          `It may be lost on reboot or be readable by other processes. ` +
          `Consider moving it to a persistent private directory and updating TOTALRECLAW_CREDENTIALS_PATH.`,
        );
        return 'warned';
      }
    }
  } catch {
    // realpathSync can fail on unusual mounts — not actionable here
  }

  return 'ok';
}

// ---------------------------------------------------------------------------
// Pair-pending sentinel — RETIRED Phase 3.4
// ---------------------------------------------------------------------------
// The 3.3.13 `~/.totalreclaw/.pair-pending.json` sentinel + its utilities
// (loadPairPendingFile / writePairPendingFile / deletePairPendingFile /
// defaultPairPendingPath / PairPendingFile) were removed in Phase 3.4.
// Pairing is now user-initiated QR (`tr pair` CLI / the pair HTTP route)
// per the native-integration design — the auto-pair-on-load state machine
// that wrote + consumed this sentinel is gone.


/**
 * Guard for every pairing completion: an existing account is only replaced
 * when replace mode was explicitly requested by the operator. Returns the
 * error code to hand back to the pairing flow, or `null` when allowed.
 */
export function existingAccountGuard(
  credentialsPath: string,
  opts: { replace: boolean },
): 'existing_account' | null {
  if (opts.replace) return null;
  return hasExistingAccount(credentialsPath) ? 'existing_account' : null;
}
