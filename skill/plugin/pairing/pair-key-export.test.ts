/**
 * Raw key bytes come from the DER export, not the JWK export, which can
 * deadlock Node 20 on a freshly generated key.
 *
 * Run with: npx tsx pairing/pair-key-export.test.ts
 */
import * as assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { test } from 'node:test';
import { derivePublicFromPrivate, generateGatewayKeypair } from './pair-crypto.js';

/** The JWK way, on an imported key (no key generation job, so no deadlock). */
function viaJwk(skB64: string): { d?: string; x?: string } {
  const der = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), Buffer.from(skB64, 'base64url')]);
  const sk = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  return { d: sk.export({ format: 'jwk' }).d, x: createPublicKey(sk).export({ format: 'jwk' }).x };
}

test('the keys are the same as the JWK way gives', () => {
  for (let i = 0; i < 200; i++) {
    const { skB64, pkB64 } = generateGatewayKeypair();
    assert.deepEqual({ d: skB64, x: pkB64 }, viaJwk(skB64));
    assert.equal(derivePublicFromPrivate(skB64), pkB64);
  }
});

// The JWK export stopped after about 1,300 to 2,200 keys on Node 20.
test('many key pairs can be generated', () => {
  for (let i = 0; i < 5000; i++) generateGatewayKeypair();
});
