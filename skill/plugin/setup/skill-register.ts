/**
 * skill-register — mirror the bundled SKILL.md + skill.json into the
 * OpenClaw workspace skills directory on plugin load so the skill is
 * auto-discovered without a separate `openclaw skills install` step.
 *
 * Why this file exists
 * --------------------
 * Historically `openclaw plugins install @totalreclaw/totalreclaw`
 * installed only the plugin code; the SKILL.md instructions had to be
 * installed via a second `openclaw skills install totalreclaw` command
 * that agents frequently skipped — leaving the agent without the
 * pairing / recall playbook. With the skill files copied into
 * `~/.openclaw/workspace/skills/totalreclaw/` at register() time, the
 * workspace skill scanner picks them up on the next gateway load, so a
 * single `openclaw plugins install` is enough for both plugin + skill.
 *
 * Scanner note (MANDATORY — do not regress)
 * -----------------------------------------
 * This file is held scanner-clean by construction:
 *   - NO `process.env` reads. The home / workspace path arrives as a
 *     parameter from the caller, so the env-harvesting rule (env + net
 *     in the same file) can never fire here.
 *   - NO outbound-network primitives or trigger words. Disk-only. The
 *     potential-exfiltration rule (disk read + net in the same file)
 *     therefore cannot fire either.
 * Do NOT add network-capable imports or trigger-word comments to this
 * file — see `../scripts/check-scanner.mjs` for the exact rule set.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRegular, staysInside } from '../memory/agent-workspaces.js';

/**
 * Minimal logger surface matching the slice of the host plugin logger
 * this helper uses. Declared locally so the module has no heavy type
 * dependency on the plugin API shape.
 */
export interface SkillRegisterLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface EnsureSkillRegisteredOptions {
  /**
   * The running plugin directory — i.e. the compiled `dist/` dir where
   * the plugin executes. SKILL.md and skill.json are resolved ONE level
   * up from this (the package root), matching the shipped tarball layout
   * (`dist/index.js` + `SKILL.md` + `skill.json` at the package root).
   */
  pluginDir: string;
  /**
   * The workspace `skills/` parent directory (typically
   * `~/.openclaw/workspace/skills`). A `totalreclaw/` subdirectory is
   * created / updated inside it. Passed in by the caller (resolved from
   * `CONFIG.openclawWorkspace`) so this file never reads the env.
   */
  skillsDir: string;
  /** The workspace that holds `skillsDir`. No link may lead out of it. */
  root?: string;
  /** Best-effort logger. Never throws. */
  logger: SkillRegisterLogger;
  /**
   * Override list of filenames to mirror. Defaults to SKILL.md +
   * skill.json. Exposed for tests; production callers omit it.
   */
  files?: readonly string[];
}

const DEFAULT_FILES: readonly string[] = ['SKILL.md', 'skill.json'];
const SKILL_SUBDIR = 'totalreclaw';

/**
 * Renews the skill copy that is already in `<skillsDir>/totalreclaw/`. No copy
 * is created: the manifest link (`skills: ["."]`) gives the host the skill, and
 * a new file in an empty workspace makes OpenClaw skip its first set-up. A copy
 * that is there wins over the manifest one, so it must not stay old.
 * Never throws.
 */
export function ensureSkillRegistered(opts: EnsureSkillRegisteredOptions): void {
  const { pluginDir, skillsDir, root, logger } = opts;
  const files = opts.files ?? DEFAULT_FILES;

  // Package root is one level up from the compiled `dist/` dir. This
  // mirrors the readPluginVersion() resolution in fs-helpers.ts.
  const packageRoot = path.dirname(pluginDir);
  const destDir = path.join(skillsDir, SKILL_SUBDIR);

  for (const file of files) {
    const src = path.join(packageRoot, file);
    const dest = path.join(destDir, file);
    try {
      if (!fs.existsSync(dest) || (root && !staysInside(root, dest))) continue;
      if (!fs.existsSync(src)) {
        // Bundled file absent (trimmed tarball / dev source tree).
        logger.warn(
          `TotalReclaw: skill auto-register — bundled source not found, skipping: ${file}`,
        );
        continue;
      }
      const next = fs.readFileSync(src, 'utf-8');
      // A link inside the workspace stays a link.
      const real = fs.realpathSync(dest);
      if (readRegular(real) === next) continue;
      // A rename does not follow a link that appears after the check. The name
      // is random: a file left by a stopped process must not be in the way.
      const temp = `${real}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temp, next, { flag: 'wx' });
        fs.renameSync(temp, real);
      } finally {
        fs.rmSync(temp, { force: true });
      }
      logger.info(`TotalReclaw: skill auto-register — installed ${file} -> ${destDir}`);
    } catch (err) {
      logger.warn(
        `TotalReclaw: skill auto-register failed for ${dest}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
}

/**
 * A line for the user when the copy in this workspace differs from ours and is
 * behind a link out of the workspace, so it is not renewed.
 */
export function linkedOutSkill(root: string, pluginDir: string): string | undefined {
  const skillsDir = path.join(root, 'skills');
  const dest = path.join(skillsDir, SKILL_SUBDIR, 'SKILL.md');
  try {
    if (staysInside(root, dest)) return undefined;
    if (readRegular(dest) === fs.readFileSync(path.join(path.dirname(pluginDir), 'SKILL.md'), 'utf-8')) return undefined;
  } catch {
    return undefined;
  }
  return (
    `The skill copy in ${skillsDir} is not updated, because the folder is a link out of the workspace. ` +
    `Delete ${path.join(skillsDir, SKILL_SUBDIR)}; the plugin brings its own.`
  );
}
