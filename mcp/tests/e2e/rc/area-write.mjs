/** First write of a new account, then 15 long facts (several operations), then recall. */
import { check, waitFor } from './lib.mjs';

const TOPICS = ['sourdough baking', 'sea kayaking', 'beekeeping', 'the cello', 'Ottoman history', 'bicycle repair', 'orchid growing',
  'amateur astronomy', 'Portuguese lessons', 'pottery glazing', 'trail running', 'chess openings', 'jam making', 'bird ringing', 'woodturning'];
const PADDING = [
  'They keep a notebook about it and write down what went well after each session.',
  'A neighbour taught them the basics and they still meet once a month to compare notes.',
  'They prefer to practise early on Sunday before anyone else in the house is awake.',
  'Their goal for next spring is to try a harder version of it with a small group.',
];
const long = (topic, i) => {
  let s = `User has taken up ${topic} as hobby number ${i + 1}.`;
  for (let j = 0; s.length < 1700; j++) s += ` About ${topic}, part ${j + 1}: ${PADDING[(i + j) % PADDING.length]}`;
  return s;
};

export default async function (ctx) {
  const first = await ctx.call('totalreclaw_remember', { fact: 'User takes the early train on Mondays' });
  check('first', 'the first write of a new account', first.success === true && !!first.results?.[0]?.tx_hash, first);
  const facts = TOPICS.map((t, i) => ({ text: long(t, i) }));
  const res = await ctx.call('totalreclaw_remember', { facts });
  const ok = (res.results ?? []).filter((r) => r.success === true && r.fact_id);
  const hashes = new Set(ok.map((r) => r.tx_hash).filter(Boolean));
  check('write', `15 long facts stored (${ok.length}/15) in several operations (${hashes.size})`, ok.length === 15 && hashes.size > 1, res);
  console.log(`hashes: ${[...hashes].join(' ')}`);
  const vault = await waitFor(async () => {
    const v = await ctx.vault();
    return facts.every((f) => v.rows.some((r) => r.obj.text === f.text)) ? v : false;
  });
  check('write', 'all 15 are active and readable', !!vault && vault.unreadable === 0, vault ? vault.unreadable : 'not indexed');
  const recall = await ctx.call('totalreclaw_recall', { query: 'beekeeping hobby' });
  const rank = (recall.memories ?? []).findIndex((m) => /taken up beekeeping/.test(JSON.stringify(m))) + 1;
  console.log(`recall: ${recall.memories?.length} results, the beekeeping fact is number ${rank || 'absent'}; fields: ${Object.keys(recall.memories?.[0] ?? {}).join(',')}`);
  check('recall', 'recall has the beekeeping fact in its first three', !recall.error && rank >= 1 && rank <= 3, { rank });
}
