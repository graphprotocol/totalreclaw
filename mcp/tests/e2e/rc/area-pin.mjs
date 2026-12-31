/** Pin, recall shows it, forget and unpin ask first, then the unpinned fact is forgotten. */
import { check, sleep, waitFor } from './lib.mjs';

export default async function (ctx) {
  const res = await ctx.call('totalreclaw_remember', { fact: 'User waters the lemon tree every Friday' });
  const id = res.results?.[0]?.fact_id;
  if (!check('pin', 'remember', res.success === true && !!id, res)) return;
  await waitFor(async () => (await ctx.vault()).rows.some((r) => r.id === id));
  const pin = await ctx.call('totalreclaw_pin', { memory_id: id });
  const pinnedId = pin.new_fact_id ?? pin.memory_id ?? pin.fact_id;
  check('pin', 'pin', pin.success === true && !!pinnedId, pin);
  console.log(`hashes: ${pin.tx_hash}`);
  await waitFor(async () => (await ctx.vault()).rows.some((r) => r.id === pinnedId));
  const recall = await ctx.call('totalreclaw_recall', { query: 'lemon tree' });
  check('pin', 'recall shows it pinned', !!recall.memories?.some((m) => m.pinned === true), recall);
  const forget = await ctx.call('totalreclaw_forget', { memory_id: pinnedId });
  check('pin', 'forget of a pinned memory asks', forget.confirmation_required === 'pinned_forget', forget);
  const ask = await ctx.call('totalreclaw_unpin', { memory_id: pinnedId });
  check('pin', 'unpin asks', ask.confirmation_required === 'pinned_unpin' && !!ask.confirm_token, ask);
  await sleep(7_000);
  const un = await ctx.call('totalreclaw_unpin', { memory_id: pinnedId, confirm_token: ask.confirm_token });
  const newId = un.new_fact_id ?? un.memory_id ?? un.fact_id;
  check('pin', 'unpin with the token', un.success === true && !!newId, un);
  console.log(`hashes: ${un.tx_hash}`);
  await waitFor(async () => (await ctx.vault()).rows.some((r) => r.id === newId));
  const gone = await ctx.call('totalreclaw_forget', { memory_id: newId });
  check('pin', 'the unpinned memory is forgotten', gone.complete === true, gone);
}
