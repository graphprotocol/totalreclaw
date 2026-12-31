/** totalreclaw_debrief runs the sensitive-data check (#1052). Values are invented test values. */
import { check, sleep, waitFor } from './lib.mjs';

const CARD = '4111 1111 1111 1111';
const KEY = 'AKIAIOSFODNN7EXAMPLE';

export default async function (ctx) {
  const clean = await ctx.call('totalreclaw_debrief', { crystal: { narrative: 'Planned the herb garden and chose clay pots.', key_outcomes: ['Clay pots for the basil'] } });
  check('debrief', 'a clean summary is stored', clean.success === true && !!clean.fact_id, clean);
  console.log(`hashes: ${clean.tx_hash}`);
  const text = await ctx.call('totalreclaw_debrief', { crystal: { narrative: `Paid the seed order with card ${CARD}.` } });
  check('debrief', 'secret in the narrative: not stored, asks', text.success !== true && text.stored !== true && !!text.confirm_token, text);
  const list = await ctx.call('totalreclaw_debrief', { crystal: { narrative: 'Set up the watering timer.', key_outcomes: ['Timer set to six in the morning', `access key ${KEY}`] } });
  check('debrief', 'secret in a list entry: the entry is removed, the rest stored', list.success === true && !!list.removed_sensitive, list);
  const old = await ctx.call('totalreclaw_debrief', { facts: [{ text: `The card for the nursery is ${CARD}` }] });
  check('debrief', 'secret in the older facts form: not stored', old.success !== true && old.stored !== true, old);
  await waitFor(async () => (await ctx.vault()).rows.some((r) => /watering timer/.test(r.blob)));
  await sleep(20_000);
  const v = await ctx.vault();
  check('debrief', 'both clean summaries are active', v.rows.some((r) => /herb garden/.test(r.blob)) && v.rows.some((r) => /watering timer/.test(r.blob)), v.rows.length);
  check('debrief', 'no active row holds the card number or the key', !v.rows.some((r) => r.blob.includes(CARD) || r.blob.includes(KEY)), v.rows.length);
  check('debrief', 'no server log line holds them', !ctx.stderr().includes(CARD) && !ctx.stderr().includes(KEY));
}
