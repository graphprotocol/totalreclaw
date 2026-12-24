/**
 * Recovery-phrase checks in managed mode (#926, #942, #944).
 *
 * Spec: docs/specs/totalreclaw/pqai/926-bip39-checksum.md. Only public BIP-39
 * test vectors are used. Keys are compared as booleans so that no failure
 * prints key material.
 *
 * Needs a `@totalreclaw/core` with `phraseStatus` / `canonicalPhrase`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

jest.mock('permissionless/accounts', () => ({
  // The CREATE2 lookup needs an RPC. Return an address that names the owner
  // (never the owner's own, which is no account), so the test sees which key
  // `deriveSmartAccountAddress` hands to the factory.
  toSimpleSmartAccount: jest.fn(async ({ owner }: { owner: { address: string } }) => ({
    address: `0x${owner.address.slice(2).split('').reverse().join('')}`,
  })),
}));

import { createCredentialActivator } from '../src/credential-activation.js';
import { notConfiguredResponse, type UnusableCredentials } from '../src/dispatch.js';
import { deriveSmartAccountAddress } from '../src/smart-account-address.js';
import {
  resolveManagedCredential,
  UnsupportedCredentialsError,
} from '../src/subgraph/credentials.js';
import { deriveKeys, deriveLshSeed } from '../src/subgraph/crypto.js';
import {
  NON_CANONICAL_MESSAGE,
  PHRASE_CHECKSUM_MESSAGE,
  PHRASE_LOST_MEMORIES_MESSAGE,
  enteredPhrase,
  isDerivablePhrase,
} from '../src/subgraph/phrase.js';
import { resolveOwnerAccount } from '../src/subgraph/store.js';

const FIXTURES = path.join(__dirname, '..', '..', 'tests', 'parity', 'fixtures');
const fixture = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf-8'));

const FROZEN = fixture('phrase-derivation-frozen-v1.json') as {
  cases: Array<{
    name: string;
    phrase: string;
    strict: null | {
      auth_key: string;
      encryption_key: string;
      dedup_key: string;
      salt: string;
    };
    lsh_seed: string | null;
  }>;
};
const CANONICAL = fixture('phrase-canonical-v1.json') as {
  canonical_input: {
    phrase: string;
    keys: { encryption_key: string };
    eoa: { address: string };
  };
  stored_forms: Array<{
    form: 'a' | 'b' | 'c' | 'd';
    phrase: string;
    t_core: { keys: { encryption_key: string }; lsh_seed: string };
    t_nfkd: null | { eoa_address: string };
  }>;
};

const VALID = CANONICAL.canonical_input.phrase;
/** `abandon` x12: every word is in the list, the checksum is wrong. */
const BAD_CHECKSUM = Array(12).fill('abandon').join(' ');
const storedForm = (form: string) => CANONICAL.stored_forms.find((f) => f.form === form)!;

const dirs: string[] = [];
function tmpCredentialsPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-phrase-'));
  dirs.push(dir);
  return path.join(dir, 'credentials.json');
}
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Source = 'env' | 'file';
const SOURCES: Source[] = ['env', 'file'];

/** Resolve `phrase` as the env var or as a legacy credentials.json. */
function resolve(phrase: string, source: Source) {
  const credentialsPath = tmpCredentialsPath();
  if (source === 'file') fs.writeFileSync(credentialsPath, JSON.stringify({ mnemonic: phrase }));
  return resolveManagedCredential({
    credentialsPath,
    env: source === 'env' ? { TOTALRECLAW_RECOVERY_PHRASE: phrase } : {},
  });
}

function refusal(phrase: string, source: Source): UnsupportedCredentialsError {
  try {
    resolve(phrase, source);
  } catch (err) {
    if (err instanceof UnsupportedCredentialsError) return err;
    throw err;
  }
  throw new Error('expected the credential to be refused');
}

function keysOf(phrase: string) {
  const keys = deriveKeys(phrase);
  return {
    auth_key: keys.authKey.toString('hex'),
    encryption_key: keys.encryptionKey.toString('hex'),
    dedup_key: keys.dedupKey.toString('hex'),
    salt: keys.salt.toString('hex'),
    lsh_seed: Buffer.from(deriveLshSeed(phrase, keys.salt)).toString('hex'),
  };
}

// ── #942 ────────────────────────────────────────────────────────────────────

describe('#942: a phrase with a bad checksum', () => {
  it.each(SOURCES)('%s: is refused, with the fixed message and its source', (source) => {
    const err = refusal(BAD_CHECKSUM, source);
    expect(err.reason).toBe('bad_checksum');
    expect(err.source).toBe(source);
    expect(err.message).toBe(`${PHRASE_CHECKSUM_MESSAGE} ${PHRASE_LOST_MEMORIES_MESSAGE}`);
  });

  it('the message asks the user to keep the old phrase', () => {
    expect(PHRASE_LOST_MEMORIES_MESSAGE).toBe(
      'Memories written with this phrase in this MCP server cannot be read after a restart. ' +
      'Create a new phrase. Keep a copy of the old one. If another TotalReclaw app uses the ' +
      'same credentials file, keep that file.',
    );
  });

  it('never derives keys (it used to take a random salt on every call)', () => {
    for (let call = 0; call < 2; call++) {
      expect(() => deriveKeys(BAD_CHECKSUM)).toThrow(PHRASE_CHECKSUM_MESSAGE);
      expect(() => deriveLshSeed(BAD_CHECKSUM, Buffer.alloc(32))).toThrow(PHRASE_CHECKSUM_MESSAGE);
    }
  });

  it('is not usable for managed mode', () => {
    expect(isDerivablePhrase(BAD_CHECKSUM)).toBe(false);
  });

  it('subgraph/crypto.ts has no password derivation left', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'subgraph', 'crypto.ts'), 'utf-8');
    expect(source).not.toMatch(/argon2/i);
    expect(source).not.toMatch(/randomBytes/);
  });

  it('a phrase that is not BIP-39 at all derives nothing and is not named', () => {
    for (const phrase of ['', 'correct horse battery staple', `${VALID} notaword`]) {
      expect(() => deriveKeys(phrase)).toThrow('Not a BIP-39 recovery phrase.');
    }
  });
});

// ── Stored phrases open the same vault as before ────────────────────────────

/**
 * The gates a stored phrase had to pass before #926 to open a working vault:
 * 12 or 24 words and a correct `@scure/bip39` checksum (anything else took the
 * random-salt branch, or stayed unconfigured).
 */
function workedBefore(trimmed: string): boolean {
  const words = trimmed.split(/\s+/);
  return (words.length === 12 || words.length === 24) && validateMnemonic(trimmed, wordlist);
}

describe('stored phrases against the frozen core 2.8.0 fixture', () => {
  const working = FROZEN.cases.filter((c) => workedBefore(c.phrase.trim()));

  it('covers canonical and non-canonical phrases that worked before', () => {
    const names = working.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['valid_12', 'valid_24', 'form_b_nbsp_everywhere']));
    expect(working.length).toBeGreaterThanOrEqual(8);
  });

  it.each(working.map((c) => [c.name, c] as const))(
    '%s: env and file keep the stored text and derive the same values',
    (_name, c) => {
      // Core refuses a leading byte order mark, which JavaScript `trim()`
      // removes. The expected values are then those of the trimmed text.
      const expected = c.strict ? c : FROZEN.cases.find((other) => other.phrase === c.phrase.trim())!;
      for (const source of SOURCES) {
        const credential = resolve(c.phrase, source);
        if (credential?.kind !== 'mnemonic') throw new Error('expected a phrase credential');
        expect(credential.mnemonic === c.phrase.trim()).toBe(true);
        expect(isDerivablePhrase(credential.mnemonic)).toBe(true);
        const keys = keysOf(credential.mnemonic);
        const same =
          keys.auth_key === expected.strict!.auth_key &&
          keys.encryption_key === expected.strict!.encryption_key &&
          keys.dedup_key === expected.strict!.dedup_key &&
          keys.salt === expected.strict!.salt &&
          keys.lsh_seed === expected.lsh_seed;
        expect(same).toBe(true);
      }
    },
  );

  it.each(FROZEN.cases.filter((c) => !workedBefore(c.phrase.trim())).map((c) => [c.name, c] as const))(
    '%s: did not work before; it is refused, or derives the core values',
    (_name, c) => {
      for (const source of SOURCES) {
        let mnemonic: string | undefined;
        try {
          const credential = resolve(c.phrase, source);
          if (credential?.kind === 'mnemonic') mnemonic = credential.mnemonic;
        } catch (err) {
          expect(err).toBeInstanceOf(UnsupportedCredentialsError);
        }
        if (mnemonic === undefined || !isDerivablePhrase(mnemonic)) continue;
        // Only 15, 18 and 21 word phrases become usable.
        expect([15, 18, 21]).toContain(mnemonic.split(' ').length);
        expect(keysOf(mnemonic).encryption_key === c.strict!.encryption_key).toBe(true);
      }
    },
  );
});

// ── The four stored forms (spec section 5 part 2) ───────────────────────────

describe('non-canonical stored forms', () => {
  it.each(['a', 'd'])('form %s: refused with NON_CANONICAL_MESSAGE', (form) => {
    for (const source of SOURCES) {
      const err = refusal(storedForm(form).phrase, source);
      expect(err.reason).toBe('non_canonical_whitespace');
      expect(err.source).toBe(source);
      expect(err.message).toBe(NON_CANONICAL_MESSAGE);
      expect(err.message).toContain('Keep an exact copy of the old text first.');
    }
    expect(isDerivablePhrase(storedForm(form).phrase.trim())).toBe(false);
  });

  it.each(['b', 'c'])('form %s: kept as stored, with a warning; same keys and address', async (form) => {
    const stored = storedForm(form);
    for (const source of SOURCES) {
      const credential = resolve(stored.phrase, source);
      expect(credential).toEqual({
        kind: 'mnemonic',
        mnemonic: stored.phrase,
        phraseWarning: 'non_canonical_whitespace',
      });
    }
    const keys = keysOf(stored.phrase);
    expect(keys.encryption_key === stored.t_core.keys.encryption_key).toBe(true);
    expect(keys.lsh_seed === stored.t_core.lsh_seed).toBe(true);

    // Rows 29 and 30: the address that is registered is the address that signs.
    const registered = await deriveSmartAccountAddress(stored.phrase);
    const signer = resolveOwnerAccount({ mnemonic: stored.phrase } as never).address.toLowerCase();
    expect(registered).toBe(`0x${signer.slice(2).split('').reverse().join('')}`);
    expect(signer).toBe(stored.t_nfkd!.eoa_address.toLowerCase());
  });

  it('a phrase with a leading byte order mark still starts, with the same keys', () => {
    for (const source of SOURCES) {
      const credential = resolve(`\uFEFF${VALID}`, source);
      expect(credential).toEqual({ kind: 'mnemonic', mnemonic: VALID });
    }
    expect(keysOf(VALID).encryption_key === CANONICAL.canonical_input.keys.encryption_key).toBe(true);
    expect(resolveOwnerAccount({ mnemonic: VALID } as never).address.toLowerCase()).toBe(
      CANONICAL.canonical_input.eoa.address.toLowerCase(),
    );
  });
});

// ── Entry order (spec section 4.0 step 2) ───────────────────────────────────

describe('enteredPhrase', () => {
  const words = VALID.split(' ');

  it.each(CANONICAL.stored_forms.map((f) => [f.form, f.phrase] as const))(
    'form %s becomes the single-space phrase',
    (_form, phrase) => {
      expect(enteredPhrase(phrase)).toBe(VALID);
    },
  );

  it.each([
    ['upper case', VALID.toUpperCase()],
    ['byte order mark at both ends', `\uFEFF${VALID}\uFEFF`],
    ['byte order mark between words', words.join('\uFEFF')],
    ['styled capital letter', `\u{1D400}${VALID.slice(1)}`],
    ['full-width word', ['\uFF41\uFF42\uFF41\uFF4E\uFF44\uFF4F\uFF4E', ...words.slice(1)].join(' ')],
  ])('accepts %s', (_name, typed) => {
    expect(enteredPhrase(typed)).toBe(VALID);
  });
});

// ── Activation: unconfigured, and the reason survives ───────────────────────

function activatorFor(source: Source, phrase: string) {
  const credentialsPath = tmpCredentialsPath();
  if (source === 'file') fs.writeFileSync(credentialsPath, JSON.stringify({ mnemonic: phrase }));
  let state: { mnemonic: string } | null = null;
  let unusable: UnusableCredentials | undefined;
  const initFromMnemonic = jest.fn(async (mnemonic: string, _warning?: string) => ({ mnemonic }));
  const activator = createCredentialActivator<{ mnemonic: string }>({
    credentialsPath,
    isSelfHosted: () => false,
    resolveCredential: () =>
      resolveManagedCredential({
        credentialsPath,
        env: source === 'env' ? { TOTALRECLAW_RECOVERY_PHRASE: phrase } : {},
      }),
    initFromBundle: async () => {
      throw new Error('no bundle in this test');
    },
    initFromMnemonic,
    isUsableMnemonic: isDerivablePhrase,
    ownerAddress: () => '0x',
    getState: () => state,
    commit: (next) => {
      state = next;
    },
    getUnusable: () => unusable,
    setUnusable: (u) => {
      unusable = u;
    },
    log: () => {},
  });
  return { activator, initFromMnemonic, getUnusable: () => unusable, credentialsPath };
}

describe('activation', () => {
  it('env: unconfigured, and the reason survives later tool calls', async () => {
    const t = activatorFor('env', BAD_CHECKSUM);
    await t.activator.activate('startup');
    for (let call = 0; call < 3; call++) {
      await t.activator.tryReload();
      expect(t.getUnusable()).toMatchObject({ reason: 'bad_checksum', source: 'env' });
    }
    expect(t.initFromMnemonic).not.toHaveBeenCalled();
  });

  it('file: the reason clears when the file is removed', async () => {
    const t = activatorFor('file', BAD_CHECKSUM);
    await t.activator.activate('startup');
    expect(t.getUnusable()).toMatchObject({ reason: 'bad_checksum', source: 'file' });
    fs.unlinkSync(t.credentialsPath);
    await t.activator.tryReload();
    expect(t.getUnusable()).toBeUndefined();
    expect(t.initFromMnemonic).not.toHaveBeenCalled();
  });

  it('passes the warning to initFromMnemonic', async () => {
    const t = activatorFor('env', storedForm('b').phrase);
    await t.activator.activate('startup');
    expect(t.initFromMnemonic).toHaveBeenCalledWith(storedForm('b').phrase, 'non_canonical_whitespace');
  });
});

describe('notConfiguredResponse for a refused phrase', () => {
  const textOf = (u: UnusableCredentials) => JSON.parse(notConfiguredResponse(u).content[0].text);

  it.each(['bad_checksum', 'non_canonical_whitespace'] as const)('%s from the file allows pairing', (reason) => {
    const body = textOf({ reason, message: 'fixed message.', source: 'file' });
    expect(body.reason).toBe(reason);
    expect(body.message).toContain('fixed message.');
    expect(body.message).toContain('replace=true');
    expect(body.message).not.toContain('Do not call totalreclaw_pair');
  });

  it.each(['bad_checksum', 'non_canonical_whitespace'] as const)('%s from the env var says to remove it', (reason) => {
    const body = textOf({ reason, message: 'fixed message.', source: 'env' });
    expect(body.message).toContain('remove TOTALRECLAW_RECOVERY_PHRASE');
    expect(body.message).toContain('Do not call totalreclaw_pair until then');
    expect(body.message).not.toContain('replace=true');
  });
});
