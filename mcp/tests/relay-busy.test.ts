/** A write waits at most 30 s in all for `Retry-After`. */

import { boundedFetch, busyIn, busyMessage, forgetBusyFields, RelayBusyError } from '../src/subgraph/relay-busy';
import { shortErrorMessage } from '../src/tools/write-errors';
import { markUserOpSent, submitOutcome, userOpSends } from '../src/forget/submit-outcome';

const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

const answers = (...list: Array<[number, string?]>) => {
  global.fetch = (async () => {
    const [status, retry] = list.shift()!;
    return new Response('{}', { status, headers: retry ? { 'Retry-After': retry } : {} });
  }) as typeof fetch;
};

describe('boundedFetch', () => {
  test.each([429, 503])('a long Retry-After on %s fails at once', async (status) => {
    answers([status, '3600']);
    const err = await boundedFetch()('http://relay.invalid').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayBusyError);
    expect(busyIn(err)).toEqual({ retryAfterS: 3600, sent: false });
  });

  test('short waits add up to 30 s for one write', async () => {
    answers([429, '20'], [200], [429, '20']);
    const f = boundedFetch();
    expect((await f('http://relay.invalid')).status).toBe(429);
    expect((await f('http://relay.invalid')).status).toBe(200);
    await expect(f('http://relay.invalid')).rejects.toBeInstanceOf(RelayBusyError);
  });

  test('an HTTP date counts too; no header and other statuses pass', async () => {
    answers([429, new Date(Date.now() + 600_000).toUTCString()], [429], [500, '3600']);
    await expect(boundedFetch()('http://relay.invalid')).rejects.toBeInstanceOf(RelayBusyError);
    expect((await boundedFetch()('http://relay.invalid')).status).toBe(429);
    expect((await boundedFetch()('http://relay.invalid')).status).toBe(500);
  });
});

describe('what the busy answer says', () => {
  const wrapped = () => new Error('UserOperation failed', { cause: new RelayBusyError(3600, 'http://relay.invalid') });

  test('nothing sent: refused, with when to try again', () => {
    expect(submitOutcome(wrapped())).toBe('refused');
    expect(shortErrorMessage(wrapped())).toBe('The service is busy. Nothing was sent. Try again in about 60 minutes.');
    expect(busyMessage({ retryAfterS: 45, sent: false })).toContain('about 45 seconds');
  });

  test('a 429 on a second send does not cover for the first one', async () => {
    const sends = userOpSends();
    const request = () => sends.onFetchRequest({} as Request, { body: '{"method":"eth_sendUserOperation"}' });
    await request();
    await request();
    const err = sends.mark(wrapped());
    expect(submitOutcome(err)).toBe('unknown');
    expect(shortErrorMessage(err)).not.toContain('Nothing was sent');
  });

  test('after the send it does not say nothing was sent', () => {
    const err = markUserOpSent(wrapped());
    expect(submitOutcome(err)).toBe('unknown');
    expect(shortErrorMessage(err)).toBe(
      'The service is busy and the write was not confirmed. Check again in about 60 minutes.',
    );
  });

  test('a forget adds error and message only for a refused write', () => {
    expect(forgetBusyFields('write_failed', 60)).toMatchObject({ error: 'service_busy' });
    expect(forgetBusyFields('reads_unavailable', 60)).toEqual({});
    expect(forgetBusyFields('write_failed', undefined)).toEqual({});
  });
});
