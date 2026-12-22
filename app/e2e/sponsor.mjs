/**
 * The client signs only a sponsored call that it built itself. The same rule as
 * `src/lib/userop.ts`, for the staging scripts in this folder.
 */
const SPONSOR_FIELDS = [
  "callGasLimit",
  "verificationGasLimit",
  "preVerificationGas",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "paymaster",
  "paymasterData",
  "paymasterVerificationGasLimit",
  "paymasterPostOpGasLimit",
];

// A 20-byte address. All zeros means "no paymaster" to the EntryPoint.
const PAYMASTER_ADDRESS = /^0x(?!0{40})[0-9a-fA-F]{40}$/;
// EntryPoint v0.7 packs gas and fee values in 128 bits: at most 32 hex digits.
const HEX_NUMBER = /^0x[0-9a-fA-F]{1,32}$/;

export function applySponsorship(op, sponsor) {
  const refused = () => new Error("The relay did not sponsor this write. Nothing was signed.");
  for (const field of SPONSOR_FIELDS) {
    const value = sponsor?.[field];
    if (value == null) continue;
    const isNumber = field !== "paymaster" && field !== "paymasterData";
    if (isNumber && (typeof value !== "string" || !HEX_NUMBER.test(value))) throw refused();
    op[field] = value;
  }
  if (typeof op.paymaster !== "string" || !PAYMASTER_ADDRESS.test(op.paymaster)) throw refused();
}

/** A nonce answer must be a hex value of nonce key 0 (below 2^64). Empty means 0. */
export function checkedNonce(answer) {
  const nonce = !answer || answer === "0x" ? "0x0" : answer;
  if (typeof nonce !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(nonce) || BigInt(nonce) >= 1n << 64n) {
    throw new Error("The account nonce is not usable. Nothing was signed.");
  }
  return nonce;
}
