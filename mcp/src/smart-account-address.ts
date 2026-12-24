/**
 * The Smart Account address of the key on this computer, shared by managed-mode
 * startup (`index.ts`) and the pair flow's relay ack (`tools/pair.ts`,
 * totalreclaw-relay#79).
 *
 * It is computed by core (CREATE2, the same on every chain): never looked up on
 * the network, and never taken from typed text, a file or a server answer.
 * Compare addresses without upper and lower case.
 */
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';

/** Lowercased Smart Account address of the account that `ownerAddress` owns. */
export function accountAddressOf(ownerAddress: string): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  return core.smartAccountAddress(ownerAddress);
}

/** Lowercased Smart Account address for `mnemonic`. */
export async function deriveSmartAccountAddress(mnemonic: string): Promise<string> {
  return accountAddressOf(mnemonicToAccount(mnemonic).address);
}

/** Lowercased Smart Account address for the owner's private key (hex). */
export function smartAccountAddressOfKey(privateKeyHex: string): string {
  return accountAddressOf(privateKeyToAccount(`0x${privateKeyHex.replace(/^0x/, '')}`).address);
}

/**
 * What `totalreclaw_status` and `totalreclaw_account` say when a credentials
 * file names another account address than its key gives; `undefined` when it
 * names the right one.
 */
export function fileAddressNote(fileAddress: string, ownerAddress: string, account: string): string | undefined {
  const named = fileAddress.toLowerCase();
  if (named === account.toLowerCase()) return undefined;
  if (named === ownerAddress.toLowerCase()) {
    // Some Hermes versions wrote this. An index that takes the owner from the
    // record (DataEdge V1) holds what was saved with it under that address.
    return (
      "The credentials file names the signing key's own address as the account. " +
      'TotalReclaw uses the account address of the key. Memories saved earlier under ' +
      "the key's own address may not be shown."
    );
  }
  return (
    'The credentials file names another account address than its key gives. TotalReclaw uses the ' +
    'address of the key; memories saved earlier under the other address are not shown.'
  );
}

/**
 * Pair-ack resolver: the paired Smart Account, or `undefined` on ANY failure.
 * Never returns a fallback (e.g. the EOA) — the relay uses the value to look
 * up the account's plan, so a wrong address is worse than none.
 */
export async function resolvePairedSmartAccount(mnemonic: string): Promise<string | undefined> {
  try {
    return await deriveSmartAccountAddress(mnemonic);
  } catch {
    return undefined;
  }
}
