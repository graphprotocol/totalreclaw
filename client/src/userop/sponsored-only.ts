/**
 * The client signs only a sponsored call that it built itself.
 *
 * `signUserOperation` sees the finished operation, after every paymaster and gas
 * answer, so this one check covers single, batch and first writes.
 */

// All zeros means "no paymaster" to the EntryPoint.
const PAYMASTER_ADDRESS = /^0x(?!0{40})[0-9a-fA-F]{40}$/;

export function sponsoredOnly<A extends { signUserOperation: (...args: any[]) => Promise<`0x${string}`> }>(
  account: A,
): A {
  const sign = account.signUserOperation;
  account.signUserOperation = async (op: any) => {
    if (typeof op.paymaster !== 'string' || !PAYMASTER_ADDRESS.test(op.paymaster)) {
      throw new Error('The relay did not sponsor this write. Nothing was signed.');
    }
    delete op.paymasterAndData; // not a v0.7 field, and not part of the hash
    return sign.call(account, op);
  };
  return account;
}
