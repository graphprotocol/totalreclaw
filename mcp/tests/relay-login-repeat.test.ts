/**
 * The sign-in sends a UserOp again after a dead token. What it carries can have
 * been forgotten during the new sign-in: the check before a send runs again,
 * through viem's real HTTP transport and the fetch wrappers of a write.
 */
import { http } from 'viem';
import { userOpSends } from '../src/forget/submit-outcome';
import { RelayLogin } from '../src/relay-login';
import { relayAnswers } from '../src/subgraph/refused';
import { boundedFetch } from '../src/subgraph/relay-busy';

const core = require('@totalreclaw/core') as {
  signLogin: (challengeJson: string, privateKeyHex: string, relayUrl: string) => string;
};
const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

test.each([true, false])('forgotten during the new sign-in: %s', async (forget) => {
  let forgotten = false;
  let logins = 0;
  let sent = 0;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith('/challenge')) {
      if (logins > 0 && forget) forgotten = true;
      return json({ nonce: `0x${'ab'.repeat(32)}`, domain: 'relay.test', chain_id: 100, expiry: 1893456000 });
    }
    if (url.endsWith('/login')) return json({ access_token: `T${++logins}`, expires_in: 86400 });
    if (new Headers(init.headers).get('authorization') !== 'Bearer T2') return json({ error_code: 'token_expired' }, 401);
    sent++;
    return json({ jsonrpc: '2.0', id: 1, result: '0xok' });
  }) as typeof fetch;

  const login = new RelayLogin({
    relayUrl: 'http://relay.test',
    smartAccount: '0x' + '11'.repeat(20),
    authKeyHex: 'cd'.repeat(32),
    signingKeyHex: () => '11'.repeat(32),
    signLogin: core.signLogin,
  });
  const stopped = new Error('forgotten');
  const sends = userOpSends(() => {
    if (forgotten) throw stopped;
  });
  const relay = relayAnswers(boundedFetch({ fetch: login.fetch } as never));
  const transport = http('http://relay.test/v1/bundler', {
    fetchFn: relay.fetch,
    onFetchRequest: sends.onFetchRequest,
    retryCount: 0,
  })({});
  const answer = transport.request({ method: 'eth_sendUserOperation', params: [] });

  if (!forget) {
    await expect(answer).resolves.toBe('0xok');
    expect(sent).toBe(1);
    return;
  }
  const err = await answer.then(() => undefined, (e: unknown) => sends.mark(e));
  // As a stop before the first send: the check's own error, so the caller knows nothing left.
  expect(err).toBe(stopped);
  expect(sent).toBe(0);
});
