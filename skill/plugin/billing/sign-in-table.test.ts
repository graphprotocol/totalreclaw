// scanner-sim: allow (test only; not in the npm package)
/**
 * The shared sign-in table (tests/parity/fixtures/login-session-v1.json), run
 * against the plugin's copy of the sign-in with the plugin's own core.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { RelayLogin } from './relay-login.js';

const core = createRequire(import.meta.url)('@totalreclaw/core') as {
  signLogin: (challengeJson: string, privateKeyHex: string, relayUrl: string) => string;
};
const table = JSON.parse(
  readFileSync(new URL('../../../tests/parity/fixtures/login-session-v1.json', import.meta.url), 'utf8'),
) as { cases: Array<{ name: string; core_without_login?: boolean; steps: any[] }> };

const RELAY = 'https://relay.example.test';
const AUTH_KEY = 'cd'.repeat(32);
const SIGNING_KEY = '11'.repeat(32);
const name = (authorization: string | null) =>
  authorization === null ? null : authorization === `Bearer ${AUTH_KEY}` ? 'key' : authorization.replace('Bearer tra_stg_', '');

async function run({ steps, core_without_login }: (typeof table.cases)[number]): Promise<void> {
  let clock = 1000;
  const logs: string[] = [];
  const signatures: string[] = [];
  let relay: Record<string, any> = {};
  let seen: Array<{ route: string; authorization: string | null }> = [];

  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const url = String(input);
    const route = url.includes('/v1/auth/') ? url.slice(url.lastIndexOf('/') + 1) : 'call';
    const authorization = name(new Headers(init.headers).get('authorization'));
    seen.push({ route, authorization });
    if (route === 'login') signatures.push(JSON.parse(String(init.body)).signature);
    const answer = route === 'call' && relay.call_by_token ? relay.call_by_token[authorization!] : relay[route]?.shift();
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
      await login.close();
      assert.deepEqual(of('logout').map((r) => r.authorization), expected.logout_authorization);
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
    assert.deepEqual(outcomes.map((o) => o.result), Array(step.calls).fill(want));
    assert.deepEqual(of('call').map((r) => r.authorization).sort(), [...expected.call_authorization].sort());
    assert.equal(of('challenge').length, expected.challenges);
    assert.equal(of('login').length, expected.logins);
    assert.deepEqual(of('login').map((r) => r.authorization).filter((a) => a !== null), expected.login_authorization ?? []);
    assert.equal(login.mode(), expected.mode);
    if (expected.log_lines !== undefined) assert.equal(logs.length, expected.log_lines);
    const said = [...outcomes.map((o) => o.said), ...logs].join('\n');
    for (const part of expected.text_contains ?? []) assert.ok(said.includes(part), part);
    for (const secret of ['tra_stg_', AUTH_KEY, SIGNING_KEY, ...signatures]) assert.ok(!said.includes(secret));
    // An answer that was never asked for.
    assert.deepEqual(Object.entries(relay).filter(([, left]) => Array.isArray(left) && left.length > 0), []);
  }
}

async function main(): Promise<void> {
  assert.ok(table.cases.length > 10);
  for (const entry of table.cases) {
    await run(entry).catch((err) => {
      throw new Error(`${entry.name}: ${err.message}`);
    });
    console.log(`ok - ${entry.name}`);
  }
}

main().then(() => console.log('ALL TESTS PASSED'), (err) => { console.error(err); process.exit(1); });
