/**
 * Smart Account address derivation, shared by managed-mode startup
 * (`index.ts` `initSubgraphState`) and the pair flow's relay ack
 * (`tools/pair.ts`, totalreclaw-relay#79).
 *
 * The address is deterministic (CREATE2, byte-equal on every chain), but
 * computing it goes through the EntryPoint (`getSenderAddress`, an RPC
 * round-trip) — core has no CREATE2 helper, so this stays the single
 * client-side implementation rather than growing a second one.
 */
import { mnemonicToAccount } from 'viem/accounts';
import { createPublicClient, http, type Address, type LocalAccount } from 'viem';
import { baseSepolia } from 'viem/chains';
import { toSimpleSmartAccount } from 'permissionless/accounts';
import { entryPoint07Address } from 'viem/account-abstraction';

/** The address of the account could not be had. Worth another try later. */
export class AccountAddressUnavailableError extends Error {
  constructor(reason: string) {
    super(`Smart Account lookup failed: ${reason}`);
    this.name = 'AccountAddressUnavailableError';
  }
}

/** A 20-byte address that is neither zero nor the owner key's own address. */
export function isAccountAddress(address: string, ownerAddress: string): boolean {
  const account = address.toLowerCase();
  return /^0x[0-9a-f]{40}$/.test(account) && !/^0x0{40}$/.test(account) && account !== ownerAddress.toLowerCase();
}

/** Lowercased Smart Account address of `owner`. Throws `AccountAddressUnavailableError`. */
export async function lookupAccountAddress(owner: LocalAccount): Promise<string> {
  const entryPointAddr = (process.env.TOTALRECLAW_ENTRYPOINT_ADDRESS || entryPoint07Address) as Address;

  // Smart Account address is deterministic via CREATE2 — use Base Sepolia for derivation
  // (same address regardless of chain).
  const publicClient = createPublicClient({
    chain: baseSepolia,
    transport: http(),
  });

  let address: string;
  try {
    const smartAccount = await toSimpleSmartAccount({
      // @ts-ignore - viem/permissionless type intersection conflict
      client: publicClient,
      owner,
      entryPoint: {
        address: entryPointAddr,
        version: '0.7',
      },
    });
    address = smartAccount.address.toLowerCase();
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    throw new AccountAddressUnavailableError(`the network endpoint did not answer (${why})`);
  }
  if (!isAccountAddress(address, owner.address)) {
    throw new AccountAddressUnavailableError('the network endpoint answered with an address that cannot be the account');
  }
  return address;
}

/** Lowercased Smart Account address for `mnemonic`. Throws `AccountAddressUnavailableError`. */
export async function deriveSmartAccountAddress(mnemonic: string): Promise<string> {
  return lookupAccountAddress(mnemonicToAccount(mnemonic));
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
