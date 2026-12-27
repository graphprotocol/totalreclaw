/**
 * The places that must use the forgotten list (#934). Each line here failed no
 * test when it was taken out, so their presence is asserted in the source.
 * Run with: npx tsx memory/forget-wiring.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const index = read('../index.ts');
const cli = read('../cli/tr-cli.ts');
const deps = read('./forget-deps.ts');
const tools = read('./tools.ts');

const wiring: Array<[string, string, RegExp]> = [
  ['extraction screens its facts', index, /facts = guard\.screen\(facts\);/],
  ['extraction checks each fact', index, /if \(guard\.blocks\(factForBlob,/],
  ['extraction notes what it queued', index, /guard\.queued\(factId,/],
  ['the batch is sent guarded', index, /await sendGuarded\(\{\s*guard,/],
  ['memory_save asks', index, /screenedStore\(guardedStore\(saveTool, forgottenList,/],
  ['memory_save hands on what was asked about', read('./native-store.ts'), /ctx\.gate \? \{ skipStoreGate: true, \.\.\.pin, \.\.\.asked \} : asked\)/],
  ['one count line for what automatic extraction left out', index, /if \(guard\.leftOut > 0 && sourceOverride !== 'explicit'\) \{\s*logger\.info\(`forget check: left out \$\{guard\.leftOut\} extracted memories`\);/],
  ['a session summary is checked from the start of its conversation', index, /since: conversationStart\(messages\) \}\);[\s\S]*since: conversationStart\(messages\)/],
  ['extraction gets what was asked about', index, /writeGuard\(forgottenList\(\), opts\?\.askedIds, undefined, opts\?\.since\)/],
  ['the digest store is stopped by a forget', index, /beforeSend: digestStop\(forgottenList, canonicalClaimJson\),/],
  ['tr pin, retype and set_scope check the list', cli, /guardCuration\(buildCurationDeps\(ctx\), new RecentWrites\(\), ctx\.forgotten\)/],
  ['pin and retype check at the send', index, /await submitAsOne\(payloads, config, beforeSend\)/],
  ['the same for the tr commands', cli, /await submitAsOne\(payloads, config, beforeSend\)/],
  ['tr remember checks again before the send', cli, /submitFactBatchOnChain\(\[protobuf\], config, \{\s*beforeSend:/],
  ['memory_forget uses the saved list', index, /list: forgottenList\(\) \?\? undefined,/],
  ['the digest is not used after a forget', index, /forgottenAt: forgottenList\(\)\?\.changedAt,/],
  ['the digest is compiled without forgotten rows', index, /forgotten: forgottenRows\(forgottenList\(\)\),/],
  ['automatic recall leaves forgotten and just removed rows out', index, /justRemoved\([^\n]*recentWrites\)\) continue;[\s\S]*?\(id\) => recallBlobs\.get\(id\) \?\? ''/],
  ['the existing-memories block hides them', index, /hiddenRows\(accountOwner\(\), rows, forgottenList\(\), recentWrites\)/],
  ['a removed row is no candidate for the contradiction check', index, /rows\.filter\(\(r\) => !mayBeRemoved\(owner, r\.id, recentWrites\)\)/],
  ['a forget notes its removals before it sends them', read('./forget-op.ts'), /writes\.noteRemoval\(deps\.owner, p\.id\)\);[\s\S]{0,300}?await deps\.submit\(batch\);/],
  ['search hides them', index, /justRemoved\([^\n]*recentWrites\)\) continue;[\s\S]*?\(id\) => blobs\.get\(id\) \?\? ''/],
  ['get hides it', index, /hiddenRows\(subgraphOwner, \[row\], forgottenList\(\), recentWrites\)/],
  ['pin and retype see the saved list', index, /\}, recentWrites, forgottenList\(\)\);/],
  ['the batch write can be stopped', index, /submitFactBatchOnChain\(pendingPayloads, batchConfig, \{ beforeSend, setAside: queuedRemovals\.length === 0 \}\)/],
  ['tr remember refuses', cli, /ctx\.forgotten\.size > 0 && checkWrite\(guardCore\(\), text, null, ctx\.forgotten\.entries\(\)\)\) \{\s*die\(/],
  ['tr forget uses the saved list', cli, /list: ctx\.forgotten,/],
  ['the user is told once when the sensitive-data check cannot run', index, /return withDigest\(withDigest\(found, digest\), notice\);/],
  ['the terminal remember command checks for sensitive data', cli, /const sensitive = piiDecision\(text\);/],
  ['the digest read fails loudly', index, /searchSubgraphBroadened: async \(o, n, a\) => searchSubgraphBroadened\(o, n, a\),/],
  ['a forgotten reason is left out before the blob is built', index, /guard\.withoutForgottenReason\(/],
  ['the curate tool passes the note on', tools, /message \+= ` \$\{result\.forgotten_check\}`/],
  ['the tr commands print the note', cli, /if \(result\.forgotten_check\) log\(result\.forgotten_check\)/],
  ['tr remember says when the list cannot be read', cli, /const checkOff = ctx\.forgotten\.cannotRead \? CHECK_OFF : undefined/],
  ['an unsaved list is not complete', deps, /listSaved: \(\) => !a\.list \|\| \(a\.list\.flush\(\) && !a\.list\.blockedNow\),/],
];

let failed = 0;
for (const [name, source, pattern] of wiring) {
  try {
    assert.match(source, pattern);
    console.log(`ok - ${name}`);
  } catch {
    failed++;
    console.log(`not ok - ${name}: ${pattern}`);
  }
}
// The real handler, registered by the real plugin.
try {
  const { default: plugin } = await import('../index.js');
  const { pinConfirmations } = await import('./pin-confirm.js');
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const noop = (): void => {};
  plugin.register({
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    config: { agents: { defaults: { model: {} } }, models: { providers: {} } },
    pluginConfig: {},
    registerTool: noop, registerService: noop, registerCli: noop, registerCommand: noop, registerHttpRoute: noop,
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
  } as unknown as Parameters<typeof plugin.register>[0]);
  const token = pinConfirmations.issue('c', 's');
  await handlers.get('message_received')!({}, {}); // web chat: no sender
  assert.equal(pinConfirmations.sameTurn(token), false);
  console.log('ok - a message from the user starts a new turn');

  // Members of one group share `from`: the sender id tells them apart.
  const send = (senderId: string) => handlers.get('message_received')!({ from: 'room', senderId }, { channelId: 'web', senderId });
  await send('alice');
  const asked = pinConfirmations.issue('c', 's');
  await send('bob');
  assert.equal(pinConfirmations.sameTurn(asked), true);
  await send('alice');
  assert.equal(pinConfirmations.sameTurn(asked), false);
  console.log('ok - only the person that was asked gives the yes');
} catch (err) {
  failed++;
  console.log(`not ok - a message from the user starts a new turn: ${String(err).slice(0, 300)}`);
}
process.exit(failed ? 1 : 0);
