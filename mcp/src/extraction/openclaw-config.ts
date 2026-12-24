/**
 * What the automatic capture needs from OpenClaw's config: the main model, the
 * providers and the plugin's `extraction` settings. The chats are OpenClaw's,
 * so their text goes only to a provider named here.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mainModelRef } from './llm-client.js';

export interface OpenClawModelSettings {
  primaryModel?: string;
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
    config = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'there is no such file' : 'it is not readable as JSON';
    return { configProblem: `The main model is not known: ${file} could not be read (${why}).` };
  }
  const vars: Record<string, unknown> = { ...config?.env, ...config?.env?.vars };
  // "${NAME}" in a setting stands for an environment variable.
  const fill = (value: unknown): any => {
    if (typeof value === 'string') {
      return value.replace(/\$\{([A-Z_][A-Z0-9_]*)\}/g, (_, name: string) => String(env[name] ?? vars[name] ?? ''));
    }
    if (Array.isArray(value)) return value.map(fill);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)]));
    }
    return value;
  };
  return {
    primaryModel: mainModelRef(config?.agents),
    openclawProviders: fill(config?.models?.providers),
    pluginConfig: fill(config?.plugins?.entries?.totalreclaw?.config),
    openclawEnv: vars,
  };
}
