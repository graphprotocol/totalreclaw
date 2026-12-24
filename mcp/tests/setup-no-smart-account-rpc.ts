/**
 * Global Jest setup (setupFilesAfterEnv) — totalreclaw-relay#79.
 *
 * The pair-ack resolver answers "unknown" here, so the ack stays the plain
 * `{ type: 'ack' }` existing tests expect. Tests of the address-on-ack path
 * pass their own `resolveWalletAddress`, and tests of the resolver itself use
 * `jest.requireActual`. `deriveSmartAccountAddress` (used by managed-mode
 * startup) is left real: it is computed, without a network call.
 */
jest.mock('../src/smart-account-address', () => ({
  ...jest.requireActual('../src/smart-account-address'),
  resolvePairedSmartAccount: jest.fn(async () => undefined),
}));
