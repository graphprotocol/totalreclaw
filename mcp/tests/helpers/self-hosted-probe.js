/**
 * `node -r` preload for tests/self-hosted-process.test.ts.
 *
 * 1. Skips the self-hosted client's embedding-model load (~344MB download).
 *    `init()` already tolerates a model that is not loaded.
 * 2. Appends what the server derives to TR_TEST_CAPTURE: the auth-key hash
 *    handed to `register`, and the inputs of `login`. The published client
 *    drops the hash when it serialises the request, so the wire does not show
 *    it. Test-vector phrases only.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const dist = path.join(__dirname, '..', '..', 'node_modules', '@totalreclaw', 'client', 'dist');
const { EmbeddingModel } = require(path.join(dist, 'embedding'));
const { TotalReclawClient } = require(path.join(dist, 'api', 'client.js'));
const { TotalReclaw } = require(dist);

const capture = (entry) =>
  fs.appendFileSync(process.env.TR_TEST_CAPTURE, `${JSON.stringify(entry)}\n`);

EmbeddingModel.prototype.load = async () => {};

const register = TotalReclawClient.prototype.register;
TotalReclawClient.prototype.register = function (authKeyHash, salt) {
  capture({ call: 'register', authKeyHash: authKeyHash.toString('hex'), salt: salt.toString('hex') });
  return register.call(this, authKeyHash, salt);
};

const login = TotalReclaw.prototype.login;
TotalReclaw.prototype.login = function (userId, secret, salt) {
  capture({
    call: 'login',
    userId,
    secretSha256: crypto.createHash('sha256').update(secret).digest('hex'),
    salt: salt.toString('hex'),
  });
  return login.call(this, userId, secret, salt);
};
