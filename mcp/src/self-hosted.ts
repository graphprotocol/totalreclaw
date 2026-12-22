/**
 * Self-hosted mode credentials (#943).
 *
 * One resolver for both halves of the login: the recovery phrase and the
 * account record (userId, salt) come from the same place. There is no default
 * secret. Without a phrase, self-hosted mode does not start.
 *
 * The file is `TOTALRECLAW_CREDENTIALS_PATH` if set, else
 * `/workspace/.totalreclaw/credentials.json` if it exists, else
 * `~/.totalreclaw/credentials.json`. The record is stored under `selfHosted`,
 * next to whatever else the file holds.
 *
 * Versions up to 3.8.0 stored a bare `{userId, salt}` in the first two places
 * only, and derived keys from a fixed password whenever
 * `TOTALRECLAW_RECOVERY_PHRASE` was unset. Such a record is used only when the
 * env var is set; without it, self-hosted mode refuses to start.
 *
 * Refusal messages name files and env vars, never a value read from them.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

import { isV2BundleCredentialsFile } from './subgraph/credentials.js';

const LEGACY_CREDENTIALS_PATH = '/workspace/.totalreclaw/credentials.json';

const GUIDE =
  'https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/self-hosted-deployment.md' +
  '#if-self-hosted-mode-will-not-start';

/** Self-hosted mode cannot start safely. The message is meant for the operator. */
export class SelfHostedRefusal extends Error {
  constructor(reason: string) {
    super(`TotalReclaw self-hosted mode did not start: ${reason} Nothing was sent to the server. Help: ${GUIDE}`);
    this.name = 'SelfHostedRefusal';
  }
}

export interface SelfHostedAccount {
  userId: string;
  salt: Buffer;
}

export interface SelfHostedCredentials {
  credentialsPath: string;
  /** What the keys are derived from. Never log it. */
  secret: string;
  /** Absent until this vault has registered with the server. */
  account?: SelfHostedAccount;
}

export interface ResolveSelfHostedOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  legacyPath?: string;
}

type CredentialsFile = Record<string, unknown>;

function readCredentialsFile(filePath: string): { exists: boolean; data?: CredentialsFile } {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return { exists: (err as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { exists: true, data: parsed as CredentialsFile };
    }
  } catch {
    // Not JSON: reported as an existing file we cannot use.
  }
  return { exists: true };
}

function parseAccount(value: unknown): SelfHostedAccount | undefined {
  const record = value as { userId?: unknown; salt?: unknown } | null | undefined;
  if (typeof record?.userId !== 'string' || typeof record.salt !== 'string') return undefined;
  return { userId: record.userId, salt: Buffer.from(record.salt, 'hex') };
}

/** The same test that has always decided whether a stored phrase starts self-hosted mode. */
function storedPhrase(data: CredentialsFile | undefined): string | undefined {
  const stored = data?.mnemonic;
  if (typeof stored !== 'string') return undefined;
  const trimmed = stored.trim();
  const words = trimmed.split(/\s+/);
  const twelveWords = words.length === 12 && words.every((w) => wordlist.includes(w));
  return twelveWords || validateMnemonic(trimmed, wordlist) ? trimmed : undefined;
}

/** A file written by another client in a form we must not add keys to. */
function belongsToAnotherClient(data: CredentialsFile): boolean {
  const stored = data.mnemonic;
  return (
    data.version !== undefined ||
    data.keychain_wrapped === true ||
    (typeof stored === 'string' && stored.startsWith('__keychain__:'))
  );
}

/** Throws {@link SelfHostedRefusal}; never returns a default secret. */
export function resolveSelfHostedCredentials(
  opts: ResolveSelfHostedOptions = {},
): SelfHostedCredentials {
  const env = opts.env ?? process.env;
  const homePath = path.join(opts.homeDir ?? os.homedir(), '.totalreclaw', 'credentials.json');
  const legacyPath = opts.legacyPath ?? LEGACY_CREDENTIALS_PATH;

  const explicitPath = env.TOTALRECLAW_CREDENTIALS_PATH;
  const credentialsPath = explicitPath || (fs.existsSync(legacyPath) ? legacyPath : homePath);
  const { exists, data } = readCredentialsFile(credentialsPath);

  // The env value is used exactly as given (not trimmed): accounts registered
  // by earlier versions were keyed from the raw string.
  const envPhrase = env.TOTALRECLAW_RECOVERY_PHRASE;
  const fromEnv = !!envPhrase?.trim();
  const secret = fromEnv ? envPhrase : storedPhrase(data);

  const ownRecord = parseAccount(data?.selfHosted);
  // Only where 3.8.0 and earlier wrote, and not a `setup` / pairing file.
  const oldRecord =
    (explicitPath || credentialsPath === legacyPath) && data && !('serverUrl' in data)
      ? parseAccount(data)
      : undefined;

  if (!ownRecord && oldRecord && !fromEnv) {
    throw new SelfHostedRefusal(
      `the saved account in ${credentialsPath} was made by an older version (3.8.0 or earlier). ` +
        'If the TOTALRECLAW_RECOVERY_PHRASE setting was empty then, that version locked the ' +
        'account with a built-in password instead of your recovery phrase, so it is not safe ' +
        'to use. If the setting was there when the account was made, add it again. If not, ' +
        'rename that file (keep it, it may hold your recovery phrase), then set ' +
        'TOTALRECLAW_RECOVERY_PHRASE to start a new account.',
    );
  }

  if (!secret) {
    if (isV2BundleCredentialsFile(credentialsPath)) {
      throw new SelfHostedRefusal(
        `${credentialsPath} holds a key bundle that works only with the managed service. To ` +
          'use the managed service, remove TOTALRECLAW_SELF_HOSTED. To stay self-hosted, set ' +
          'TOTALRECLAW_RECOVERY_PHRASE, and set TOTALRECLAW_CREDENTIALS_PATH to a new file.',
      );
    }
    throw new SelfHostedRefusal(
      'it cannot find your recovery phrase. Put it in the TOTALRECLAW_RECOVERY_PHRASE setting ' +
        `of this server, or in the "mnemonic" field of ${credentialsPath}.`,
    );
  }

  const account = ownRecord ?? oldRecord;
  if (!account && exists && (!data || belongsToAnotherClient(data))) {
    throw new SelfHostedRefusal(
      `${credentialsPath} belongs to another TotalReclaw app, or is damaged, so it was left ` +
        'unchanged. Set TOTALRECLAW_CREDENTIALS_PATH to a new file.',
    );
  }

  return { credentialsPath, secret, account };
}

/** Add the account record to the credentials file, keeping everything else in it. */
function saveAccount(credentialsPath: string, account: SelfHostedAccount): void {
  const next = {
    ...readCredentialsFile(credentialsPath).data,
    selfHosted: { userId: account.userId, salt: account.salt.toString('hex') },
  };
  fs.mkdirSync(path.dirname(credentialsPath), { recursive: true, mode: 0o700 });
  // Write aside, then rename: the file may hold the recovery phrase.
  const tmp = `${credentialsPath}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, credentialsPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The part of `@totalreclaw/client` used to open a session. */
export interface SelfHostedClient {
  login(userId: string, secret: string, salt: Buffer): Promise<void>;
  register(secret: string): Promise<string>;
  getSalt(): Buffer | null;
}

/** Log in to the recorded account, or register one and record it. */
export async function connectSelfHosted(
  client: SelfHostedClient,
  credentials: SelfHostedCredentials,
): Promise<SelfHostedAccount> {
  const { account, secret, credentialsPath } = credentials;
  if (account) {
    await client.login(account.userId, secret, account.salt);
    return account;
  }
  const userId = await client.register(secret);
  const registered = { userId, salt: client.getSalt()! };
  saveAccount(credentialsPath, registered);
  return registered;
}
