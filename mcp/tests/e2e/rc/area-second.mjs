/** A new account writes twice, 5 seconds apart: the second write must not fail on the deployment check (AA10/AA20). */
import { check, sleep } from './lib.mjs';

export default async function (ctx) {
  const a = await ctx.call('totalreclaw_remember', { fact: 'User parks the bicycle behind the library' });
  check('second', 'first write', a.success === true, a);
  await sleep(5_000);
  const b = await ctx.call('totalreclaw_remember', { fact: 'User orders oat milk at the corner cafe' });
  check('second', 'second write, 5 seconds later', b.success === true, b);
}
