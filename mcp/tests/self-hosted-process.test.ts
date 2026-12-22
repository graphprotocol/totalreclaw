/**
 * #943 — self-hosted mode must never derive keys from a built-in password.
 *
 * Drives the BUILT server (`dist/index.js`) over stdio against a local fake of
 * the two endpoints the self-hosted client calls to connect (`GET /health`,
 * `POST /v1/register`), and checks which auth-key hash reaches the server.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

// The client's own key derivation. `require`: src/types/totalreclaw-client.d.ts
// declares only the class.
const { deriveKeys } = require('@totalreclaw/client') as {
  deriveKeys: (secret: string, salt: Buffer) => Promise<{ authKey: Buffer }>;
};

const DIST_ENTRY = path.join(__dirname, '..', 'dist', 'index.js');
const PRELOAD = path.join(__dirname, 'helpers', 'self-hosted-probe.js');
const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

/** One `register` or `login` the server made (see helpers/self-hosted-probe.js). */
interface Derivation {
  call: 'register' | 'login';
  authKeyHash?: string;
  secretSha256?: string;
  userId?: string;
  salt: string;
}

let server: http.Server;
let serverUrl: string;
let requests: string[] = [];
let home: string;
let child: ChildProcessWithoutNullStreams | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === '/health') return void res.end(); // empty = default message
      if (req.url === '/v1/register') return void res.end(Buffer.from([0x08, 0x01])); // success
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-943-'));
});

afterEach(() => {
  if (child && child.exitCode === null) child.kill('SIGKILL');
  child = undefined;
  fs.rmSync(home, { recursive: true, force: true });
});

const defaultCredentialsPath = () => path.join(home, '.totalreclaw', 'credentials.json');
const capturePath = () => path.join(home, 'derivations.jsonl');

function derivations(): Derivation[] {
  if (!fs.existsSync(capturePath())) return [];
  return fs
    .readFileSync(capturePath(), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Derivation);
}

function writeCredentials(content: unknown): void {
  fs.mkdirSync(path.dirname(defaultCredentialsPath()), { recursive: true });
  fs.writeFileSync(defaultCredentialsPath(), JSON.stringify(content));
}

function launch(env: Record<string, string> = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('TOTALRECLAW_')),
  );
  child = spawn(process.execPath, ['-r', PRELOAD, DIST_ENTRY], {
    env: {
      ...base,
      HOME: home,
      USERPROFILE: home,
      TOTALRECLAW_SELF_HOSTED: 'true',
      TOTALRECLAW_SERVER_URL: serverUrl,
      TR_TEST_CAPTURE: capturePath(),
      ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const running = child;
  let stderr = '';
  running.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
  const answers = new Map<number, (m: unknown) => void>();
  let buffered = '';
  running.stdout.on('data', (c: Buffer) => {
    buffered += c.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as { id?: number };
      if (message.id !== undefined) answers.get(message.id)?.(message);
    }
  });
  const send = (message: object) =>
    running.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (id: number, method: string, params: object) =>
    new Promise<any>((resolve) => {
      answers.set(id, resolve);
      send({ id, method, params });
    });
  return {
    exited: new Promise<number | null>((resolve) => running.on('exit', resolve)),
    stderr: () => stderr,
    /** Any memory tool makes the server connect (register or log in). */
    async connect() {
      await request(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'tr-943-test', version: '0.0.0' },
      });
      send({ method: 'notifications/initialized' });
      return request(2, 'tools/call', { name: 'totalreclaw_recall', arguments: { query: 'x' } });
    },
  };
}

async function authKeyHash(secret: string, saltHex: string): Promise<string> {
  const { authKey } = await deriveKeys(secret, Buffer.from(saltHex, 'hex'));
  return crypto.createHash('sha256').update(authKey).digest('hex');
}

/** Exit code, or 'running' if the server is still up after 10 s. */
async function exitCode(session: { exited: Promise<number | null> }) {
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([
    session.exited,
    new Promise<'running'>((resolve) => {
      timer = setTimeout(() => resolve('running'), 10_000);
    }),
  ]);
  clearTimeout(timer);
  return code;
}

describe('self-hosted keys come from the recovery phrase (#943)', () => {
  it('phrase only in credentials.json: registers with keys from that phrase', async () => {
    writeCredentials({ mnemonic: PHRASE });
    await launch().connect();

    const [registered, ...rest] = derivations();
    expect(rest).toEqual([]);
    expect(registered.call).toBe('register');
    expect(registered.authKeyHash).toBe(await authKeyHash(PHRASE, registered.salt));

    const saved = JSON.parse(fs.readFileSync(defaultCredentialsPath(), 'utf-8'));
    expect(saved.mnemonic).toBe(PHRASE);
    expect(saved.selfHosted.salt).toBe(registered.salt);
  }, 180_000);

  it('phrase in the env var: registers with keys from that phrase, as before', async () => {
    await launch({ TOTALRECLAW_RECOVERY_PHRASE: PHRASE }).connect();

    const [registered] = derivations();
    expect(registered.authKeyHash).toBe(await authKeyHash(PHRASE, registered.salt));
  }, 180_000);

  it('existing account record + env phrase: same login as before, file unchanged', async () => {
    const record = { userId: 'u-1', salt: 'ab'.repeat(32) };
    const recordPath = path.join(home, 'record.json');
    fs.writeFileSync(recordPath, JSON.stringify(record));
    // Versions up to 3.8.0 handed the raw env value to the KDF: not trimmed.
    const raw = `${PHRASE}\n`;
    await launch({
      TOTALRECLAW_RECOVERY_PHRASE: raw,
      TOTALRECLAW_CREDENTIALS_PATH: recordPath,
    }).connect();

    expect(derivations()).toEqual([
      {
        call: 'login',
        userId: record.userId,
        secretSha256: crypto.createHash('sha256').update(raw).digest('hex'),
        salt: record.salt,
      },
    ]);
    expect(requests).not.toContain('POST /v1/register');
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf-8'))).toEqual(record);
  }, 180_000);

  it('no phrase anywhere: refuses to start and sends nothing', async () => {
    const session = launch();
    expect(await exitCode(session)).toBe(1);
    expect(session.stderr()).toContain('TOTALRECLAW_RECOVERY_PHRASE');
    expect(requests).toEqual([]);
  }, 30_000);

  it('old account record without the env phrase: refuses, names the guide, echoes no secret', async () => {
    // The affected setup: phrase in credentials.json, env var unset, and the
    // account record that 3.8.0 and earlier wrote to a different file.
    writeCredentials({ mnemonic: PHRASE });
    const recordPath = path.join(home, 'record.json');
    fs.writeFileSync(recordPath, JSON.stringify({ userId: 'u-1', salt: 'ab'.repeat(32) }));
    const session = launch({ TOTALRECLAW_CREDENTIALS_PATH: recordPath });
    expect(await exitCode(session)).toBe(1);
    expect(session.stderr()).toContain('self-hosted-deployment.md');
    expect(session.stderr()).not.toContain('abandon');
    expect(requests).toEqual([]);
    expect(derivations()).toEqual([]);
  }, 30_000);
});
