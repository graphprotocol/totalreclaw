/**
 * @jest-environment node
 */

/**
 * Where a user meets the phrase checks (#926, #942, #944):
 * `totalreclaw_status`, `totalreclaw_pair`, the relay pairing completion, the
 * `setup` wizard, and two real starts of the built server.
 *
 * Only public BIP-39 test vectors. Needs a `@totalreclaw/core` with
 * `phraseStatus`, and `npm run build` for the process test.
 */

import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';

const mockHome: string = jest
  .requireActual('fs')
  .mkdtempSync(jest.requireActual('path').join(jest.requireActual('os').tmpdir(), 'tr-mcp-home-'));
jest.mock('node:os', () => ({ ...jest.requireActual('os'), homedir: () => mockHome }));

const mockAnswers: string[] = [];
jest.mock('node:readline', () => ({
  createInterface: () => ({
    question: (_q: string, cb: (a: string) => void) => cb(mockAnswers.shift() ?? ''),
    close: () => {},
  }),
}));
jest.mock('@huggingface/transformers', () => ({ pipeline: jest.fn(async () => undefined) }));

import { encryptPairingPayload, generateGatewayKeypair, type GatewayKeypair } from '../src/pair-crypto.js';
import {
  awaitPhraseUpload,
  type RelayCompletionResult,
  type RemotePairSession,
} from '../src/pair-remote-client.js';
import { runSetup, CREDENTIALS_PATH } from '../src/cli/setup.js';
import { handlePair, ENV_PHRASE_REFUSED_MESSAGE } from '../src/tools/pair.js';
import { handleStatus } from '../src/tools/status.js';
import { NON_CANONICAL_WARNING, PHRASE_CHECKSUM_MESSAGE } from '../src/subgraph/phrase.js';

const VALID = `${'abandon '.repeat(11)}about`;
const BAD_CHECKSUM = Array(12).fill('abandon').join(' ');
const VALID_15 = `${'abandon '.repeat(14)}address`;

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
  mockAnswers.length = 0;
  jest.restoreAllMocks();
});
afterAll(() => fs.rmSync(mockHome, { recursive: true, force: true }));

function okFetch(body: unknown): jest.Mock {
  const mock = jest.fn(async () => ({ ok: true, status: 200, json: async () => body, text: async () => '' }));
  global.fetch = mock as unknown as typeof fetch;
  return mock;
}

// ── totalreclaw_status ──────────────────────────────────────────────────────

describe('totalreclaw_status', () => {
  const billing = { tier: 'free', free_writes_used: 1, free_writes_limit: 250, expires_at: null };
  const status = async (phraseWarnings?: Array<'non_canonical_whitespace'>) => {
    okFetch(billing);
    const res = await handleStatus(
      { serverUrl: 'http://relay.test', authKeyHex: 'aa', phraseWarnings },
      { wallet_address: '0xabc' },
    );
    return JSON.parse(res.content[0].text);
  };

  it('reports the fixed code and the warning text', async () => {
    const body = await status(['non_canonical_whitespace']);
    expect(body.warnings).toEqual(['non_canonical_whitespace']);
    expect(body.formatted).toContain(NON_CANONICAL_WARNING);
  });

  it('has no warnings field otherwise', async () => {
    for (const none of [undefined, []]) {
      const body = await status(none);
      expect(body).not.toHaveProperty('warnings');
      expect(body.formatted).not.toContain('Warning');
    }
  });
});

// ── totalreclaw_pair ────────────────────────────────────────────────────────

describe('totalreclaw_pair with a refused phrase', () => {
  const unusable = (source: 'env' | 'file') => ({
    reason: 'bad_checksum' as const,
    message: 'fixed message.',
    source,
  });

  it('env var: refuses with the unset-the-variable message and opens no session', async () => {
    const openSession = jest.fn();
    const res = await handlePair(
      {},
      { replace: true },
      {
        credentialsPath: path.join(mockHome, 'none.json'),
        getUnusableCredentials: () => unusable('env'),
        openSession,
      },
    );
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).message).toBe(ENV_PHRASE_REFUSED_MESSAGE);
    expect(openSession).not.toHaveBeenCalled();
  });

  it('file: replace=true opens a replace session', async () => {
    const credentialsPath = path.join(mockHome, 'refused.json');
    fs.writeFileSync(credentialsPath, JSON.stringify({ mnemonic: BAD_CHECKSUM }));
    const openSession = jest.fn(async () => {
      throw new Error('stop after opening');
    });
    await handlePair(
      {},
      { replace: true },
      { credentialsPath, getUnusableCredentials: () => unusable('file'), openSession },
    ).catch(() => undefined);
    expect(openSession).toHaveBeenCalledWith(expect.objectContaining({ replace: true }));
  });
});

// ── Relay pairing completion ────────────────────────────────────────────────

class FakeWebSocket extends EventEmitter {
  static readonly OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  sent: any[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
}

/** Run the default validator and completion normalisation on `typed`. */
async function complete(typed: string) {
  const gateway: GatewayKeypair = generateGatewayKeypair();
  const device = generateGatewayKeypair();
  const token = 'token-phrase';
  const ws = new FakeWebSocket();
  const completePairing = jest.fn(async (_: { mnemonic: string }) => ({ state: 'active' }) as RelayCompletionResult);
  const done = awaitPhraseUpload(
    {
      url: 'https://relay.test/pair/p/token-phrase#pk=x',
      pin: '123456',
      token,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      keypair: gateway,
      mode: 'import',
      _ws: ws as unknown as RemotePairSession['_ws'],
    },
    { completePairing },
  );
  const { nonceB64, ciphertextB64 } = encryptPairingPayload({
    skLocalB64: device.skB64,
    pkRemoteB64: gateway.pkB64,
    sid: token,
    plaintext: Buffer.from(typed, 'utf-8'),
  });
  ws.emit(
    'message',
    Buffer.from(
      JSON.stringify({ type: 'forward', client_pubkey: device.pkB64, nonce: nonceB64, ciphertext: ciphertextB64 }),
    ),
  );
  const error = await done.then(
    () => undefined,
    (err: Error) => err,
  );
  return { ws, completePairing, error };
}

describe('relay pairing completion', () => {
  it.each([
    ['upper case with extra spaces', `  ${VALID.toUpperCase().replace(' ', '   ')} \n`, VALID],
    ['a byte order mark and no-break spaces', `\uFEFF${VALID.split(' ').join('\u00A0')}`, VALID],
    ['15 words', VALID_15, VALID_15],
  ])('hands the canonical form to the handler: %s', async (_name, typed, expected) => {
    const { completePairing, error } = await complete(typed);
    expect(error).toBeUndefined();
    expect(completePairing).toHaveBeenCalledWith(expect.objectContaining({ mnemonic: expected }));
  });

  it('nacks a bad checksum and says why, without the phrase', async () => {
    const { ws, completePairing, error } = await complete(BAD_CHECKSUM);
    expect(ws.sent).toEqual([{ type: 'nack', error: 'invalid_mnemonic' }]);
    expect(completePairing).not.toHaveBeenCalled();
    expect(error?.message).toContain(PHRASE_CHECKSUM_MESSAGE);
    expect(error?.message).not.toContain('abandon');
  });

  it('nacks text that is not a phrase', async () => {
    const { ws, completePairing } = await complete('twelve made up words that are not in any list at all ok');
    expect(ws.sent).toEqual([{ type: 'nack', error: 'invalid_mnemonic' }]);
    expect(completePairing).not.toHaveBeenCalled();
  });
});

// ── setup wizard ────────────────────────────────────────────────────────────

describe('setup wizard, existing phrase', () => {
  const quiet = () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  };
  /** The user's own terminal: `setup` runs nowhere else (#984). */
  const TERMINAL = { env: {}, stdin: { isTTY: true }, stdout: { isTTY: true } };

  it('saves the canonical, lower-cased form', async () => {
    quiet();
    const fetchMock = okFetch({ user_id: 'u1' });
    mockAnswers.push('y', VALID.toUpperCase().split(' ').join('\u00A0'));
    await runSetup(TERMINAL);
    expect(CREDENTIALS_PATH.startsWith(mockHome)).toBe(true);
    expect(JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf-8')).mnemonic).toBe(VALID);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a bad checksum before registering or saving', async () => {
    quiet();
    fs.rmSync(CREDENTIALS_PATH, { force: true });
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    const fetchMock = okFetch({ user_id: 'u1' });
    mockAnswers.push('y', BAD_CHECKSUM);
    await expect(runSetup(TERMINAL)).rejects.toThrow('exit 1');
    expect(errors.mock.calls.flat().join(' ')).toContain(PHRASE_CHECKSUM_MESSAGE);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('abandon');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fs.existsSync(CREDENTIALS_PATH)).toBe(false);
  });
});

// ── The built server ────────────────────────────────────────────────────────

const DIST_ENTRY = path.join(__dirname, '..', 'dist', 'index.js');

/** A running server, initialised, in a throwaway HOME. */
async function startServer(
  env: Record<string, string>,
  { home = fs.mkdtempSync(path.join(mockHome, 'start-')), preload = '' } = {},
) {
  const args = preload ? ['--require', preload, DIST_ENTRY] : [DIST_ENTRY];
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH ?? '', HOME: home, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const waiters = new Map<number, (m: any) => void>();
  let buffer = '';
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) {
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
    }
  });
  let id = 0;
  const request = (method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const own = ++id;
      const timer = setTimeout(() => reject(new Error(`no response to ${method}`)), 30_000);
      waiters.set(own, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: own, method, params })}\n`);
    });
  await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'phrase-test', version: '0.0.0' },
  });
  return {
    call: async (name: string, args: unknown): Promise<string> => {
      const res = await request('tools/call', { name, arguments: args });
      return res.result.content[0].text;
    },
    stderr: () => stderr,
    stop: () => child.kill('SIGKILL'),
  };
}


async function oneStart(phrase: string, serverUrl: string) {
  const server = await startServer({
    TOTALRECLAW_RECOVERY_PHRASE: phrase,
    TOTALRECLAW_SERVER_URL: serverUrl,
  });
  try {
    const recall = JSON.parse(await server.call('totalreclaw_recall', { query: 'anything' }));
    const pair = JSON.parse(await server.call('totalreclaw_pair', { replace: true }));
    return { recall, pair, stderr: server.stderr() };
  } finally {
    server.stop();
  }
}

describe('built server with a bad-checksum env phrase (dist/index.js)', () => {
  it('stays unconfigured on two starts and sends nothing to the server', async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      for (let start = 0; start < 2; start++) {
        const { recall, pair, stderr } = await oneStart(BAD_CHECKSUM, url);
        expect(recall.reason).toBe('bad_checksum');
        expect(recall.message).toContain(PHRASE_CHECKSUM_MESSAGE);
        expect(recall.message).toContain('remove TOTALRECLAW_RECOVERY_PHRASE');
        expect(pair.message).toBe(ENV_PHRASE_REFUSED_MESSAGE);
        expect(stderr).not.toContain('abandon');
      }
      expect(requests).toEqual([]);
    } finally {
      server.close();
    }
  }, 120_000);
});

describe('built self-hosted server with a credentials file that is not JSON', () => {
  it('returns a fixed message with no part of the file', async () => {
    const credentialsPath = path.join(mockHome, 'self-hosted.json');
    fs.writeFileSync(credentialsPath, 'MARKERVALUE not json');
    // Stands in for a model download that does not end (#980): the client
    // downloads the embedding model when it starts, and the file has to be
    // reported without it.
    const preload = path.join(mockHome, 'no-model.cjs');
    fs.writeFileSync(
      preload,
      `const Module = require('module');
       const load = Module._load;
       const never = () => new Promise(() => {});
       Module._load = function (request, ...rest) {
         if (request !== '@huggingface/transformers') return load.call(this, request, ...rest);
         return { AutoTokenizer: { from_pretrained: never }, AutoModel: { from_pretrained: never }, pipeline: never, env: {} };
       };`,
    );
    const server = await startServer(
      {
        TOTALRECLAW_SELF_HOSTED: 'true',
        TOTALRECLAW_RECOVERY_PHRASE: VALID,
        TOTALRECLAW_CREDENTIALS_PATH: credentialsPath,
        TOTALRECLAW_SERVER_URL: 'http://127.0.0.1:9',
      },
      { preload },
    );
    try {
      const text = await server.call('totalreclaw_recall', { query: 'anything' });
      expect(text).toContain('is not valid JSON.');
      expect(text).not.toContain('MARKER');
      expect(server.stderr()).not.toContain('MARKER');
    } finally {
      server.stop();
    }
  }, 120_000);
});

describe('built server with a refused phrase in credentials.json', () => {
  it('stays unconfigured, offers replace, sends nothing and leaves the file', async () => {
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      requests.push(req.url ?? '');
      res.writeHead(500).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const home = fs.mkdtempSync(path.join(mockHome, 'refused-'));
    const credentialsPath = path.join(home, '.totalreclaw', 'credentials.json');
    const content = JSON.stringify({ mnemonic: BAD_CHECKSUM });
    fs.mkdirSync(path.dirname(credentialsPath));
    fs.writeFileSync(credentialsPath, content);
    const running = await startServer(
      { TOTALRECLAW_SERVER_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` },
      { home },
    );
    try {
      const recall = JSON.parse(await running.call('totalreclaw_recall', { query: 'anything' }));
      expect(recall.reason).toBe('bad_checksum');
      expect(recall.message).toContain(PHRASE_CHECKSUM_MESSAGE);
      expect(recall.message).toContain('replace=true');
      expect(running.stderr()).not.toContain('abandon');
      expect(fs.readFileSync(credentialsPath, 'utf-8')).toBe(content);
      expect(requests).toEqual([]);
    } finally {
      running.stop();
      server.close();
    }
  }, 120_000);
});

describe('built server with a phrase that has no-break spaces', () => {
  it('starts configured and reports the warning', async () => {
    // Stands in for the relay and the chain: the child sends nothing outside.
    const preload = path.join(mockHome, 'fake-network.cjs');
    fs.writeFileSync(
      preload,
      `global.fetch = async (input, init) => {
         const url = String(input.url || input);
         const body = init && init.body ? JSON.parse(init.body) : {};
         const reply = (value) => new Response(JSON.stringify(value), {
           status: 200, headers: { 'content-type': 'application/json' } });
         if (body.jsonrpc) {
           return reply({ jsonrpc: '2.0', id: body.id, result: '0x' + '0'.repeat(24) + '11'.repeat(20) });
         }
         if (url.startsWith('http://relay.test/v1/register')) return reply({ user_id: 'u1' });
         if (url.startsWith('http://relay.test/v1/billing/status')) {
           return reply({ tier: 'free', free_writes_used: 0, free_writes_limit: 250, expires_at: null,
                          chain_id: 100, data_edge_address: '0x' + '22'.repeat(20) });
         }
         return new Response('{}', { status: 404 });
       };`,
    );
    const running = await startServer(
      { TOTALRECLAW_RECOVERY_PHRASE: VALID.split(' ').join('\u00A0'), TOTALRECLAW_SERVER_URL: 'http://relay.test' },
      { preload },
    );
    try {
      const status = JSON.parse(await running.call('totalreclaw_status', {}));
      expect(status.warnings).toEqual(['non_canonical_whitespace']);
      expect(status.formatted).toContain(NON_CANONICAL_WARNING);
      expect(running.stderr()).not.toContain('abandon');
    } finally {
      running.stop();
    }
  }, 120_000);
});
