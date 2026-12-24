/**
 * What the automatic capture needs from OpenClaw's config: the main model, the
 * providers and the plugin's `extraction` settings. The chats are OpenClaw's,
 * so their text goes only to a provider named here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSON5 from 'json5';

export interface OpenClawModelSettings {
  agents?: unknown;
  openclawProviders?: Record<string, { baseUrl: string; apiKey?: string; api?: string; models?: Array<{ id: string }> }>;
  pluginConfig?: Record<string, unknown>;
  openclawEnv?: Record<string, unknown>;
  configProblem?: string;
}

export function readOpenClawModelSettings(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): OpenClawModelSettings {
  const file =
    env.OPENCLAW_CONFIG_PATH || path.join(env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw'), 'openclaw.json');
  let config: any;
  try {
    // OpenClaw accepts comments and trailing commas here.
    config = JSON5.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === 'ENOENT' ? 'there is no such file' : (code ?? 'it is not valid JSON5');
    return { configProblem: `The main model is not known: ${file} could not be read (${why}).` };
  }
  // Settings kept in other files are not followed, so they are not known.
  const includes = (value: unknown): boolean =>
    !!value && typeof value === 'object' && Object.entries(value).some(([k, v]) => k === '$include' || includes(v));
  if (config?.$include !== undefined || [config?.agents, config?.plugins, config?.models].some(includes)) {
    return { configProblem: `The main model is not known: ${file} uses $include, which is not followed here.` };
  }
  const vars: Record<string, unknown> = { ...config?.env, ...config?.env?.vars };
  // "${NAME}" in a setting stands for an environment variable. One that this
  // process does not have stays as written in an address or a provider name.
  const fill = (value: unknown, key?: string): any => {
    if (typeof value === 'string') {
      return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (written, name: string) =>
        String(env[name] || vars[name] || (key === 'apiKey' ? '' : written)),
      );
    }
    if (Array.isArray(value)) return value.map((v) => fill(v));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, k)]));
    }
    return value;
  };
  return {
    agents: config?.agents,
    openclawProviders: fill(config?.models?.providers),
    pluginConfig: fill(config?.plugins?.entries?.totalreclaw?.config),
    openclawEnv: vars,
  };
}
