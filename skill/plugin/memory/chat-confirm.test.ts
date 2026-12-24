/**
 * A confirmation belongs to the chat that asked: only a new message there
 * counts. A host that gives no session key keeps the old rule.
 * Run with: npx tsx memory/chat-confirm.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createChatGate } from '../chat-groups/gate.js';
import { ConfirmationStore, inChat, noteRun } from './pin-confirm.js';

const A = 'agent:main:main';
const B = 'agent:main:telegram:direct:222';
const ask = (store: ConfirmationStore, chat?: string) => inChat({ sessionKey: chat }, () => store.issue('c', 'v'));

let passed = 0;
function check(name: string, run: () => void): void {
  run();
  console.log(`ok ${++passed} - ${name}`);
}

check('a message from another chat is not the answer', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('web\n', A);
  const token = ask(store, A);
  store.noteUserTurn('web\n', B);
  assert.equal(store.sameTurn(token), true);
  store.noteUserTurn('web\n', A);
  assert.equal(store.sameTurn(token), false);
});

check('the asker is the sender of this chat, not of the newest message', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('telegram\n111', A);
  store.noteUserTurn('telegram\n222', B);
  assert.equal(inChat({ sessionKey: A }, () => store.currentSpeaker), 'telegram\n111');
  const token = ask(store, A);
  store.noteUserTurn('telegram\n111', A);
  assert.equal(store.sameTurn(token), false);
});

check('another sender in the same chat is still not the answer', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('telegram\n111', A);
  const token = ask(store, A);
  store.noteUserTurn('telegram\n222', A);
  assert.equal(store.sameTurn(token), true);
});

check('a message without a session key counts', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('web\n', A);
  const token = ask(store, A);
  store.noteUserTurn('web\n');
  assert.equal(store.sameTurn(token), false);
});

check('a tool call without a session key: any chat counts', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('web\n', A);
  const token = ask(store);
  store.noteUserTurn('web\n', B);
  assert.equal(store.sameTurn(token), false);
});

check('a key that no message ever had: any message counts', () => {
  const store = new ConfirmationStore();
  store.noteUserTurn('web\n', B);
  const token = ask(store, A);
  store.noteUserTurn('web\n', B);
  assert.equal(store.sameTurn(token), false);
});

check('the run tells the chat where the tool names another key (OpenClaw 2026.6.11)', () => {
  const store = new ConfirmationStore();
  noteRun({ sessionId: 's1', sessionKey: A });
  store.noteUserTurn('web\n', A);
  const token = inChat({ sessionId: 's1', sessionKey: 'agent:main:telegram:default:direct:111' }, () => store.issue('c', 'v'));
  store.noteUserTurn('web\n', B);
  assert.equal(store.sameTurn(token), true);
  store.noteUserTurn('web\n', A);
  assert.equal(store.sameTurn(token), false);
});

check('a sub-agent asks: its session has no messages, so any message counts', () => {
  const store = new ConfirmationStore();
  noteRun({ sessionId: 's2', sessionKey: 'agent:main:subagent:x' });
  store.noteUserTurn('web\n', A);
  const token = inChat({ sessionId: 's2', sessionKey: 'agent:main:subagent:x' }, () => store.issue('c', 'v'));
  store.noteUserTurn('web\n', A);
  assert.equal(store.sameTurn(token), false);
});

const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
check('message_received hands on the session key, a run its id', () => {
  assert.match(index, /noteRun\(ctx\)/);
  assert.match(index, /noteUserTurn\(`\$\{channel\}\\n\$\{sender\}`, sessionKey\)/);
});

// A guarded tool runs in its chat, also after an await.
const gate = createChatGate({ dir: '/nonexistent', log: () => {}, entry: async () => undefined });
let tool: { execute: () => Promise<unknown> } | undefined;
const store = new ConfirmationStore();
store.noteUserTurn('web\n', A);
store.noteUserTurn('cli\n', B);
gate.guard({ registerTool: (factory: (ctx: unknown) => typeof tool) => { tool = factory({ sessionKey: A }); } })
  .registerTool(() => ({ execute: async () => { await null; return store.currentSpeaker; } }));
gate.tool = async () => ({ on: true }) as never;
const seen = await tool!.execute();
check('a guarded tool runs in its chat', () => assert.equal(seen, 'web\n'));

console.log(`# ${passed} passed`);
