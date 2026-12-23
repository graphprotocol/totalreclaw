jest.mock('../src/extraction/llm-client.js', () => {
  const actual = jest.requireActual('../src/extraction/llm-client.js');
  return {
    ...actual,
    chatCompletion: jest.fn(),
    resolveLLMConfig: jest.fn(() => ({
      apiKey: 'k',
      baseUrl: 'https://llm.invalid/v1',
      model: 'm',
      apiFormat: 'openai',
    })),
  };
});
import {
  chatCompletion,
  LLMTruncatedError,
  LLMUpstreamOutageError,
  NoAnswerError,
} from '../src/extraction/llm-client.js';
import { extractFacts } from '../src/extraction/extractor.js';

const MSGS = [
  { role: 'user', content: 'I live in Porto and I work at Tidewater as an engineer.' },
  { role: 'assistant', content: 'Noted.' },
];
const mocked = chatCompletion as jest.Mock;

// 1302 is z.ai's rate limit, so it stays an outage. Its "no balance" answer is
// also a 429 (code 1113) but counts as a refused model: see no-credit.test.ts.
it('rethrows LLMUpstreamOutageError (z.ai 1302)', async () => {
  mocked.mockRejectedValueOnce(
    new LLMUpstreamOutageError('LLM upstream outage after 3 attempts: LLM API 429: {"code":"1302"}', 3, 429),
  );
  await expect(extractFacts(MSGS, 'turn')).rejects.toBeInstanceOf(LLMUpstreamOutageError);
});

it('rejects for a failed call that is not retried, so the window is not taken as read (#1061)', async () => {
  mocked.mockRejectedValueOnce(new Error('LLM API 400: bad request'));
  await expect(extractFacts(MSGS, 'turn')).rejects.toBeInstanceOf(NoAnswerError);
});

it('returns [] for a zero-facts answer', async () => {
  mocked.mockResolvedValueOnce('{"topics":[],"facts":[]}');
  await expect(extractFacts(MSGS, 'turn')).resolves.toEqual([]);
});

it('hard-cuts a single oversized first message instead of dropping it', async () => {
  mocked.mockClear();
  mocked.mockResolvedValueOnce('{"topics":[],"facts":[]}');
  const big = [
    { role: 'user', content: 'I work at Tidewater. ' + 'y'.repeat(30_000) },
    { role: 'assistant', content: 'Noted.' },
  ];
  await extractFacts(big, 'full');
  expect(mocked).toHaveBeenCalledTimes(1);
  const userPrompt = (mocked.mock.calls[0][1] as Array<{ role: string; content: string }>)[1].content;
  expect(userPrompt).toContain('I work at Tidewater.');
  expect(userPrompt.length).toBeGreaterThan(11_000);
  expect(userPrompt.length).toBeLessThan(12_500);
});

it('rethrows LLMTruncatedError, so a cut-off reply is not "nothing to extract" (#917)', async () => {
  mocked.mockRejectedValueOnce(new LLMTruncatedError('claude-sonnet-5-6', 16_000));
  await expect(extractFacts(MSGS, 'turn')).rejects.toBeInstanceOf(LLMTruncatedError);
});

it('leaves the timeout to chatCompletion, which knows the API format (#917)', async () => {
  mocked.mockClear();
  mocked.mockResolvedValueOnce('{"topics":[],"facts":[]}');
  await extractFacts(MSGS, 'turn');
  expect(mocked.mock.calls[0][2]).not.toHaveProperty('timeoutMs');
});
