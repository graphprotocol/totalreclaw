/**
 * #943 — which phrase and which account record self-hosted mode uses.
 * The end-to-end half (built server) is self-hosted-process.test.ts.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { saveCredentials } from '../src/cli/setup.js';
import {
  connectSelfHosted,
  resolveSelfHostedCredentials,
  SelfHostedRefusal,
} from '../src/self-hosted.js';

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const OTHER_PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const RECORD = { userId: 'u-1', salt: 'ab'.repeat(32) };
const ACCOUNT = { userId: 'u-1', salt: Buffer.from(RECORD.salt, 'hex') };

let home: string;
let legacyPath: string;
let homePath: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-943-unit-'));
  legacyPath = path.join(home, 'workspace', '.totalreclaw', 'credentials.json');
  homePath = path.join(home, '.totalreclaw', 'credentials.json');
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function write(filePath: string, content: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, typeof content === 'string' ? content : JSON.stringify(content));
}

const read = (filePath: string) => JSON.parse(fs.readFileSync(filePath, 'utf-8'));

const resolve = (env: NodeJS.ProcessEnv = {}) =>
  resolveSelfHostedCredentials({ env, homeDir: home, legacyPath });

/** The refusal message, or fail the test. Never contains a phrase. */
function refusal(env: NodeJS.ProcessEnv = {}): string {
  try {
    resolve(env);
  } catch (err) {
    expect(err).toBeInstanceOf(SelfHostedRefusal);
    const { message } = err as Error;
    expect(message).not.toMatch(/abandon|legal winner/);
    expect(message).toContain('self-hosted-deployment.md#if-self-hosted-mode-will-not-start');
    return message;
  }
  throw new Error('expected self-hosted mode to refuse to start');
}

describe('one path for the phrase and the account record', () => {
  it('uses ~/.totalreclaw/credentials.json by default', () => {
    write(homePath, { mnemonic: PHRASE, selfHosted: RECORD });
    expect(resolve()).toEqual({ credentialsPath: homePath, secret: PHRASE, account: ACCOUNT });
  });

  it('keeps using an existing /workspace file', () => {
    write(legacyPath, RECORD);
    write(homePath, { mnemonic: OTHER_PHRASE, selfHosted: { ...RECORD, userId: 'u-home' } });
    expect(resolve({ TOTALRECLAW_RECOVERY_PHRASE: PHRASE })).toEqual({
      credentialsPath: legacyPath,
      secret: PHRASE,
      account: ACCOUNT,
    });
  });

  it('TOTALRECLAW_CREDENTIALS_PATH wins, for the phrase too', () => {
    const custom = path.join(home, 'custom.json');
    write(custom, { mnemonic: OTHER_PHRASE });
    write(legacyPath, { mnemonic: PHRASE });
    expect(resolve({ TOTALRECLAW_CREDENTIALS_PATH: custom })).toEqual({
      credentialsPath: custom,
      secret: OTHER_PHRASE,
      account: undefined,
    });
  });

  it('does not look for the phrase in a second file', () => {
    write(homePath, { mnemonic: PHRASE });
    const custom = path.join(home, 'custom.json');
    expect(refusal({ TOTALRECLAW_CREDENTIALS_PATH: custom })).toContain(custom);
  });
});

describe('env phrase set: same secret and record as before', () => {
  it('passes the env value through untrimmed, over the file phrase', () => {
    write(legacyPath, { ...RECORD, mnemonic: OTHER_PHRASE });
    const resolved = resolve({ TOTALRECLAW_RECOVERY_PHRASE: `${PHRASE}\n` });
    expect(resolved.secret).toBe(`${PHRASE}\n`);
    expect(resolved.account).toEqual(ACCOUNT);
  });

  it('a whitespace-only env value counts as unset', () => {
    write(homePath, { mnemonic: PHRASE });
    expect(resolve({ TOTALRECLAW_RECOVERY_PHRASE: '  ' }).secret).toBe(PHRASE);
  });

  it('ignores the userId and salt of a `setup` or pairing file', () => {
    const file = { ...RECORD, serverUrl: 'http://x', mnemonic: OTHER_PHRASE };
    write(homePath, file);
    for (const env of [
      { TOTALRECLAW_RECOVERY_PHRASE: PHRASE },
      { TOTALRECLAW_RECOVERY_PHRASE: PHRASE, TOTALRECLAW_CREDENTIALS_PATH: homePath },
    ]) {
      expect(resolve(env).account).toBeUndefined();
    }
  });

  it('ignores bare userId and salt at the default path: 3.8.0 never wrote there', () => {
    write(homePath, { ...RECORD, mnemonic: OTHER_PHRASE });
    expect(resolve().account).toBeUndefined();
  });
});

describe('refusals', () => {
  it('no phrase anywhere', () => {
    expect(refusal()).toContain('TOTALRECLAW_RECOVERY_PHRASE');
    expect(fs.existsSync(homePath)).toBe(false);
  });

  it('a 3.8.0 record without the env phrase, whether or not the file has one', () => {
    write(legacyPath, RECORD);
    expect(refusal()).toContain('fixed password');
    write(legacyPath, { ...RECORD, mnemonic: PHRASE });
    expect(refusal()).toContain('fixed password');
  });

  it('a managed-service bundle and no env phrase', () => {
    write(homePath, { version: 2 });
    expect(refusal()).toContain('derived-bundle-v1');
  });

  it.each([
    ['a bundle', { version: 2 }],
    ['a keychain-wrapped file', { mnemonic: '__keychain__:v1:0xabc' }],
    ['not JSON', '{'],
  ])('will not add a record to %s', (_name, content) => {
    write(homePath, content);
    const before = fs.readFileSync(homePath, 'utf-8');
    expect(refusal({ TOTALRECLAW_RECOVERY_PHRASE: PHRASE })).toContain('separate file');
    expect(fs.readFileSync(homePath, 'utf-8')).toBe(before);
  });
});

describe('connectSelfHosted', () => {
  function fakeClient() {
    return {
      login: jest.fn(async () => {}),
      register: jest.fn(async () => 'u-new'),
      getSalt: () => ACCOUNT.salt,
    };
  }

  it('logs in to the recorded account and writes nothing', async () => {
    write(legacyPath, RECORD);
    const client = fakeClient();
    await connectSelfHosted(client, resolve({ TOTALRECLAW_RECOVERY_PHRASE: PHRASE }));
    expect(client.login).toHaveBeenCalledWith('u-1', PHRASE, ACCOUNT.salt);
    expect(client.register).not.toHaveBeenCalled();
    expect(read(legacyPath)).toEqual(RECORD);
  });

  it('registers once, keeps the rest of the file, and logs in next time', async () => {
    write(homePath, { mnemonic: PHRASE, userId: 'managed', serverUrl: 'http://x' });
    const client = fakeClient();
    await connectSelfHosted(client, resolve());
    expect(client.register).toHaveBeenCalledWith(PHRASE);
    expect(read(homePath)).toEqual({
      mnemonic: PHRASE,
      userId: 'managed',
      serverUrl: 'http://x',
      selfHosted: { userId: 'u-new', salt: RECORD.salt },
    });
    expect(fs.statSync(homePath).mode & 0o777).toBe(0o600);

    await connectSelfHosted(client, resolve());
    expect(client.register).toHaveBeenCalledTimes(1);
    expect(client.login).toHaveBeenCalledWith('u-new', PHRASE, ACCOUNT.salt);
  });

  it('`setup` keeps the self-hosted record only for the same phrase', () => {
    const saved = { userId: 'm', salt: 's', serverUrl: 'http://x' };
    write(homePath, { mnemonic: PHRASE, selfHosted: RECORD });
    saveCredentials({ ...saved, mnemonic: PHRASE }, homePath);
    expect(read(homePath).selfHosted).toEqual(RECORD);
    saveCredentials({ ...saved, mnemonic: OTHER_PHRASE }, homePath);
    expect(read(homePath).selfHosted).toBeUndefined();
  });
});
