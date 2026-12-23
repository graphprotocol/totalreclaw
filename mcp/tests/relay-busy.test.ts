/** A write waits at most 30 s in all for `Retry-After`. */

import { boundedFetch, busyIn, busyMessage, forgetBusyFields, RelayBusyError } from '../src/subgraph/relay-busy';
import { describeErrorFull, isQuotaExceededError, shortErrorMessage } from '../src/tools/write-errors';
import { isSponsorshipCallNotAllowed } from '../src/subgraph/dataedge-refresh';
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

describe('the receipt of an accepted operation', () => {
  const receipt = { method: 'POST', body: '{"method":"eth_getUserOperationReceipt"}' };

  test('a wait of up to 120 s passes and is not counted', async () => {
    answers([429, '120'], [503, '35'], [429, '20'], [429, '10'], [429, '1']);
    const f = boundedFetch();
    expect((await f('http://relay.invalid', receipt)).status).toBe(429);
    expect((await f('http://relay.invalid', receipt)).status).toBe(503);
    expect((await f('http://relay.invalid')).status).toBe(429);
    expect((await f('http://relay.invalid')).status).toBe(429);
    await expect(f('http://relay.invalid')).rejects.toBeInstanceOf(RelayBusyError);
  });

  test('a longer one is busy', async () => {
    answers([429, '121']);
    await expect(boundedFetch()('http://relay.invalid', receipt)).rejects.toBeInstanceOf(RelayBusyError);
  });
});

describe('an odd Retry-After', () => {
  test.each(['-5000', 'soon', ''])('"%s" counts as no wait', async (value) => {
    answers([429, value], [429, '30'], [429, '1']);
    const f = boundedFetch();
    expect((await f('http://relay.invalid')).status).toBe(429);
    // The whole 30 s are still there, and no more.
    expect((await f('http://relay.invalid')).status).toBe(429);
    await expect(f('http://relay.invalid')).rejects.toBeInstanceOf(RelayBusyError);
  });

  test('a huge one is busy, and the text stays readable', async () => {
    answers([429, '99999999999999999999999']);
    const err = await boundedFetch()('http://relay.invalid').catch((e: unknown) => e);
    expect(busyIn(err)!.retryAfterS).toBe(86_400);
    expect(busyMessage(busyIn(err)!)).toContain('about 1440 minutes');
  });
});

describe('after a busy answer', () => {
  test('nothing more is sent through the same fetch', async () => {
    let requests = 0;
    global.fetch = (async () => {
      requests++;
      return new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } });
    }) as typeof fetch;
    const f = boundedFetch();
    await expect(f('http://relay.invalid')).rejects.toBeInstanceOf(RelayBusyError);
    const again = await f('http://relay.invalid').catch((e: unknown) => e);
    expect(busyIn(again)).toEqual({ retryAfterS: 3600, sent: false });
    expect(requests).toBe(1);
  });

  const behind429 = async (body: string) => {
    global.fetch = (async () => new Response(body, { status: 429, headers: { 'Retry-After': '4000000' } })) as typeof fetch;
    const err = await boundedFetch()('http://relay.invalid').catch((e: unknown) => e);
    return new Error('UserOperation failed', { cause: err });
  };

  test('a quota answer and a refused sponsorship are still recognised', async () => {
    expect(isQuotaExceededError(await behind429('{"error_code":"quota_exceeded"}'))).toBe(true);
    expect(isQuotaExceededError(await behind429('{"error_code":"rate_limited"}'))).toBe(false);
    const refused = '{"error":{"data":{"reason":"sponsorship_call_not_allowed"}}}';
    expect(isSponsorshipCallNotAllowed(await behind429(refused))).toBe(true);
  });

  test('the body goes into no log, no answer and no dump, and only its start is kept', async () => {
    const err = await behind429(`{"note":"relay-body-marker","pad":"${'x'.repeat(400)}"}`);
    const busy = err.cause as RelayBusyError;
    expect(busy.answer).toHaveLength(300);
    const shown = [shortErrorMessage(err), describeErrorFull(err), busy.message, busy.stack, JSON.stringify(busy), require('util').inspect(err, { depth: 5 })];
    expect(shown.join()).not.toContain('relay-body-marker');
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

  test('a forget adds error and message for a write refused or not confirmed', () => {
    expect(forgetBusyFields('write_failed', 60)).toEqual({
      error: 'service_busy',
      message: 'The service is busy. Nothing was sent. Try again in about 60 seconds.',
    });
    expect(forgetBusyFields('write_unknown', 60)).toEqual({
      error: 'service_busy',
      message: 'The service is busy and the write was not confirmed. Check again in about 60 seconds.',
    });
    expect(forgetBusyFields('reads_unavailable', 60)).toEqual({});
    expect(forgetBusyFields('write_failed', undefined)).toEqual({});
  });
});
