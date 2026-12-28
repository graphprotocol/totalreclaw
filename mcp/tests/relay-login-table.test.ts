/**
 * The shared sign-in table (tests/parity/fixtures/login-session-v1.json),
 * run against the MCP provider with the real core signer.
 */
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { holdingSessions, RelayLogin } from '../src/relay-login';

const core = require('@totalreclaw/core') as {
  signLogin: (challengeJson: string, privateKeyHex: string, relayUrl: string) => string;
};

const table = JSON.parse(
  readFileSync(path.join(__dirname, '../../tests/parity/fixtures/login-session-v1.json'), 'utf8'),
) as { cases: Array<{ name: string; core_without_login?: boolean; steps: any[] }> };

const RELAY = 'https://relay.example.test';
const AUTH_KEY = 'cd'.repeat(32);
const SIGNING_KEY = '11'.repeat(32);

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

const name = (authorization: string | undefined) =>
  authorization === undefined
    ? null
    : authorization === `Bearer ${AUTH_KEY}`
      ? 'key'
      : authorization.replace('Bearer tra_stg_', '');

test.each(table.cases)('$name', async ({ steps, core_without_login }) => {
  let clock = 1000;
  const logs: string[] = [];
  const signatures: string[] = [];
  let relay: Record<string, any> = {};
  let seen: Array<{ route: string; authorization: string | null }> = [];

  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const route = url.includes('/v1/auth/') ? url.slice(url.lastIndexOf('/') + 1) : 'call';
    const authorization = new Headers(init.headers).get('authorization') ?? undefined;
    seen.push({ route, authorization: name(authorization) });
    if (route === 'login') signatures.push(JSON.parse(String(init.body)).signature);
    const answer =
      route === 'call' && relay.call_by_token
        ? relay.call_by_token[name(authorization)!]
        : relay[route]?.shift();
    if (!answer) throw new Error(`no answer left on ${route}`);
    if (answer.network_error) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;

  const login = new RelayLogin({
    relayUrl: RELAY,
    smartAccount: '0x' + '11'.repeat(20),
    authKeyHex: AUTH_KEY,
    signingKeyHex: () => SIGNING_KEY,
    signLogin: core_without_login ? undefined : core.signLogin,
    log: (line) => logs.push(line),
    now: () => clock,
    random: () => 0.5,
  });

  for (const step of steps) {
    clock += step.after_seconds * 1000;
    relay = structuredClone(step.relay);
    seen = [];
    logs.length = 0;
    const expected = step.expect;
    const of = (route: string) => seen.filter((r) => r.route === route);

    if (step.close) {
      await expect(login.close()).resolves.toBeUndefined();
      expect(of('logout').map((r) => r.authorization)).toEqual(expected.logout_authorization);
      continue;
    }

    const outcomes = await Promise.all(
      Array.from({ length: step.calls }, async () => {
        try {
          const res = await login.fetch(`${RELAY}/v1/subgraph`, { method: 'POST', headers: {} });
          if (res.ok) return { result: 'ok', said: '' };
          const body = (await res.json()) as Record<string, string>;
          return { result: body.error_code ?? (res.status === 401 ? 'unauthorized' : String(res.status)), said: body.error_message ?? '' };
        } catch {
          return { result: 'unreachable', said: '' };
        }
      }),
    );

    const want = expected.result === 'ok' ? 'ok' : expected.result.error_code;
    expect(outcomes.map((o) => o.result)).toEqual(Array(step.calls).fill(want));
    expect(of('call').map((r) => r.authorization).sort()).toEqual([...expected.call_authorization].sort());
    expect(of('challenge')).toHaveLength(expected.challenges);
    expect(of('login')).toHaveLength(expected.logins);
    expect(of('login').map((r) => r.authorization).filter((a) => a !== null)).toEqual(expected.login_authorization ?? []);
    const requests = seen.length;
    expect(login.mode()).toBe(expected.mode);
    expect(seen).toHaveLength(requests);
    if (expected.log_lines !== undefined) expect(logs).toHaveLength(expected.log_lines);
    const said = [...outcomes.map((o) => o.said), ...logs].join('\n');
    for (const part of expected.text_contains ?? []) expect(said).toContain(part);
    for (const secret of ['tra_stg_', AUTH_KEY, SIGNING_KEY, ...signatures]) expect(said).not.toContain(secret);
    // An answer that was never asked for.
    expect(Object.entries(relay).filter(([, left]) => Array.isArray(left) && left.length > 0)).toEqual([]);
  }
});

// Such a relay knows only accounts that registered, and a sign-in does not register.
test('a relay that goes back to no sign-in: the account is registered once, before the repeat', async () => {
  const order: string[] = [];
  let challenge = 0;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/challenge')) {
      return ++challenge === 1
        ? json(200, { nonce: '0x' + 'ab'.repeat(32), domain: 'relay.test', chain_id: 100, expiry: 1893456000 })
        : json(404, {});
    }
    if (url.endsWith('/login')) return json(200, { access_token: 'tra_stg_T1', expires_in: 86400 });
    const key = (init.headers as Record<string, string>).Authorization === `Bearer ${AUTH_KEY}`;
    order.push(key ? 'key' : 'token');
    return order.length === 1 ? json(200, {}) : key ? json(200, {}) : json(401, { error: 'Invalid credentials' });
  }) as typeof fetch;
  const login = new RelayLogin({
    relayUrl: RELAY, smartAccount: '0x' + '11'.repeat(20), authKeyHex: AUTH_KEY,
    signingKeyHex: () => SIGNING_KEY, signLogin: () => '00',
    onFallback: async () => void order.push('register'),
  });
  for (let i = 0; i < 3; i++) await login.fetch(`${RELAY}/v1/subgraph`, { method: 'POST' });
  expect(order).toEqual(['token', 'token', 'register', 'key', 'key']);
});

test('a `Headers` object keeps its headers, and the caller\'s time limit ends the wait for a sign-in', async () => {
  let sent: Headers | undefined;
  let answer = true;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    if (!answer) return new Promise<Response>(() => {});
    if (url.endsWith('/challenge')) return new Response('{}', { status: 404 });
    sent = new Headers(init.headers);
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  const make = () => new RelayLogin({
    relayUrl: RELAY, smartAccount: '0x' + '11'.repeat(20), authKeyHex: AUTH_KEY,
    signingKeyHex: () => SIGNING_KEY, signLogin: () => '00',
  });
  await make().fetch(`${RELAY}/v1/subgraph`, { headers: new Headers({ 'X-TotalReclaw-Client': 'mcp', Authorization: 'x' }) });
  expect([sent!.get('x-totalreclaw-client'), sent!.get('authorization')]).toEqual(['mcp', `Bearer ${AUTH_KEY}`]);
  answer = false;
  await expect(make().fetch(`${RELAY}/v1/subgraph`, { signal: AbortSignal.timeout(50) }))
    .rejects.toMatchObject({ name: 'SignInFailed', userOpNotSent: true });
});

test('a failed register after the fallback is tried again, not once', async () => {
  let clock = 0;
  let challenge = 0;
  let registers = 0;
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/challenge')) {
      return ++challenge === 1
        ? json(200, { nonce: '0x' + 'ab'.repeat(32), domain: 'relay.test', chain_id: 100, expiry: 1893456000 })
        : json(404, {});
    }
    if (url.endsWith('/login')) return json(200, { access_token: 'tra_stg_T1', expires_in: 86400 });
    const key = new Headers(init.headers).get('authorization') === `Bearer ${AUTH_KEY}`;
    return !key && challenge === 1 && registers === 0 && clock === 0 ? json(200, {}) : key ? json(200, {}) : json(401, {});
  }) as typeof fetch;
  const login = new RelayLogin({
    relayUrl: RELAY, smartAccount: '0x' + '11'.repeat(20), authKeyHex: AUTH_KEY,
    signingKeyHex: () => SIGNING_KEY, signLogin: () => '00', now: () => clock,
    onFallback: async () => { if (++registers === 1) throw new Error('503'); },
  });
  const call = () => login.fetch(`${RELAY}/v1/subgraph`, { method: 'POST' });
  await call();
  clock = 1;
  await call(); // the token is refused, the register fails
  await call();
  expect(registers).toBe(1);
  clock += 31_000;
  await call();
  await call();
  expect(registers).toBe(2);
});

test('closed while a tool call runs: one session until it ends, then signed out', async () => {
  const routes: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    routes.push(url.slice(url.lastIndexOf('/') + 1));
    if (url.endsWith('/challenge')) {
      return new Response(JSON.stringify({ nonce: '0x' + 'ab'.repeat(32), domain: 'relay.test', chain_id: 100, expiry: 1893456000 }));
    }
    return new Response(JSON.stringify(url.endsWith('/login') ? { access_token: 'tra_stg_T1', expires_in: 86400 } : {}));
  }) as typeof fetch;
  const login = new RelayLogin({
    relayUrl: RELAY, smartAccount: '0x' + '11'.repeat(20), authKeyHex: AUTH_KEY,
    signingKeyHex: () => SIGNING_KEY, signLogin: () => '00',
  });
  await holdingSessions(async () => {
    await login.fetch(`${RELAY}/v1/bundler`);
    await login.close();
    await login.fetch(`${RELAY}/v1/bundler`);
    await login.fetch(`${RELAY}/v1/bundler`);
  });
  expect(routes).toEqual(['challenge', 'login', 'bundler', 'bundler', 'bundler', 'logout']);
});
