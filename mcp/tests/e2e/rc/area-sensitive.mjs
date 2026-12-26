/** A secret in the text of a fact and in its reason is not stored (#1042). Values are invented test values. */
import { check, sleep, waitFor } from './lib.mjs';

const CARD = '4111 1111 1111 1111';
const KEY = 'AKIAIOSFODNN7EXAMPLE';

export default async function (ctx) {
  const t = await ctx.call('totalreclaw_remember', { fact: `User's card number is ${CARD}` });
  check('sensitive', 'secret in the fact text: not stored', t.stored !== true && t.success !== true && !!t.confirm_token, t);
  const r = await ctx.call('totalreclaw_remember', { fact: 'User chose the annual plan', reasoning: `paid with card ${CARD}` });
  check('sensitive', 'secret in the reason: not stored', r.stored !== true && r.success !== true, r);
  const b = await ctx.call('totalreclaw_remember', { facts: [
    { text: 'User keeps a herb garden on the balcony' },
    { text: 'User picked the small server', reasoning: `its access key is ${KEY}` },
  ] });
  const ok = (b.results ?? []).filter((x) => x.success === true);
  check('sensitive', 'batch: the clean fact is stored, the one with a secret reason is not', ok.length === 1, b);
  await waitFor(async () => (await ctx.vault()).rows.some((x) => /herb garden/.test(x.blob)));
  await sleep(20_000);
  const v = await ctx.vault();
  check('sensitive', 'no active row holds the card number or the key', !v.rows.some((x) => x.blob.includes(CARD) || x.blob.includes(KEY)), v.rows.length);
  check('sensitive', 'no server log line holds them', !ctx.stderr().includes(CARD) && !ctx.stderr().includes(KEY));
}
