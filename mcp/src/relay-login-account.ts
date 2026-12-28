/** The MCP server's sign-in for one account: its core signer, headers and log. */
import { mnemonicToAccount } from 'viem/accounts';

import { getClientId } from './client-id.js';
import { RelayLogin } from './relay-login.js';
import { deriveSmartAccountAddress } from './smart-account-address.js';

/** The owner key of a recovery phrase (the key that signs its writes), as hex. */
export function ownerKeyOfPhrase(mnemonic: string): string {
  return Buffer.from(mnemonicToAccount(mnemonic).getHdKey().privateKey!).toString('hex');
}

export function relayLoginOf(account: {
  serverUrl: string;
  smartAccount: string;
  authKeyHex: string;
  signingKeyHex: () => string;
  headers: () => Record<string, string>;
  onFallback?: () => Promise<unknown>;
}): RelayLogin {
  const { signLogin } = require('@totalreclaw/core') as { signLogin?: (c: string, k: string, u: string) => string };
  return new RelayLogin({
    relayUrl: account.serverUrl,
    smartAccount: account.smartAccount,
    authKeyHex: account.authKeyHex,
    signingKeyHex: account.signingKeyHex,
    headers: account.headers,
    onFallback: account.onFallback,
    signLogin: typeof signLogin === 'function' ? signLogin : undefined,
    log: (line) => console.error(`TotalReclaw: ${line}`),
  });
}

/**
 * For setup and pairing: signs in once with a phrase and signs out again. A
 * relay with sign-in makes the account at this first sign-in; `legacy` means
 * the caller registers as before.
 */
export async function signInOnce(mnemonic: string, serverUrl: string, authKeyHex: string): Promise<'session' | 'legacy'> {
  const login = relayLoginOf({
    serverUrl,
    smartAccount: await deriveSmartAccountAddress(mnemonic),
    authKeyHex,
    signingKeyHex: () => ownerKeyOfPhrase(mnemonic),
    headers: () => ({ 'X-TotalReclaw-Client': getClientId() }),
  });
  try {
    return await login.ready();
  } finally {
    await login.close();
  }
}
