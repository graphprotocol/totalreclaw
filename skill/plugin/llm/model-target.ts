/**
 * Who gets the text that the extraction reads, for messages to the user.
 */
import { resolveLLMConfig } from './llm-client.js';

export function modelTarget(): string {
  try {
    return `your configured model provider (${new URL(resolveLLMConfig()!.baseUrl).host})`;
  } catch {
    return 'your configured model provider';
  }
}
