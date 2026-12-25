/** The session summary prompts ask for nothing about a forgotten thing. */
import assert from 'node:assert/strict';

import {
  CRYSTAL_SYSTEM_PROMPT_CHAT,
  CRYSTAL_SYSTEM_PROMPT_CODING,
  DEBRIEF_SYSTEM_PROMPT,
} from './extractor.js';

for (const prompt of [CRYSTAL_SYSTEM_PROMPT_CHAT, CRYSTAL_SYSTEM_PROMPT_CODING, DEBRIEF_SYSTEM_PROMPT]) {
  assert.match(prompt, /Leave out memory work: requests to save, change or forget a memory, and the\s+answers to them\. What was decided or done stays in/);
  assert.match(prompt, /Pinning, allowing memory in a chat, rules for deleting and how this memory\s+works are memory work too\./);
  assert.match(prompt, /asked you to forget or not to store is left\s+out/);
  assert.match(prompt, /not even "User asked to delete a memory"/);
  // The last line says when to return nothing.
  assert.match(prompt, /nothing else is left[^.]*(conversations\.|sessions\.|return: \[\])$/i);
}

console.log('ALL TESTS PASSED');
