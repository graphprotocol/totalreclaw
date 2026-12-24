/**
 * Who gets the text that the extraction reads, for messages to the user.
 */
import { resolveLLMConfig } from './llm-client.js';

export interface ModelTarget {
  /** Where the text goes, to see later that it changed. */
  host: string;
  label: string;
}

/** `undefined`: no model is configured. `null`: there is one and it cannot be named. */
export function modelTarget(): ModelTarget | null | undefined {
  const config = resolveLLMConfig();
  if (!config) return undefined;
  // OpenClaw makes the call itself: no address of ours.
  if (config.host) {
    const provider = config.hostProvider ? ` (${config.hostProvider})` : '';
    return { host: `openclaw-main-model${provider}`, label: `the provider of your main model in OpenClaw${provider}` };
  }
  try {
    const { host } = new URL(config.baseUrl);
    return host ? { host, label: `your configured model provider (${host}, model ${config.model})` } : null;
  } catch {
    return null;
  }
}
