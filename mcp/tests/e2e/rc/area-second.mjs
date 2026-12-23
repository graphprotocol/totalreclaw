/** A new account writes twice in a row: the second write must not fail on the deployment check (AA10/AA20). */
import { check } from './lib.mjs';

export default async function (ctx) {
  const a = await ctx.call('totalreclaw_remember', { fact: 'User parks the bicycle behind the library' });
  check('second', 'first write', a.success === true, a);
  const b = await ctx.call('totalreclaw_remember', { fact: 'User orders oat milk at the corner cafe' });
  check('second', 'second write, sent at once', b.success === true, b);
}
