/**
 * Only the relay's guarded paths can say that this version is too old.
 * Run with: `npx tsx billing/too-old.test.ts`
 */
import assert from 'node:assert/strict';

import { noteRelayStatus, relayTooOld } from './too-old.js';

noteRelayStatus(426, 'https://rpc.gnosischain.com');
noteRelayStatus(426, 'https://relay.test/v1/billing/status?wallet_address=0x1');
noteRelayStatus(403, 'https://relay.test/v1/subgraph');
assert.equal(relayTooOld(), false);
noteRelayStatus(426, 'https://relay.test/v1/bundler');
assert.equal(relayTooOld(), true);
console.log('too old flag: ok');
