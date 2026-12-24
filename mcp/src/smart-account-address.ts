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
