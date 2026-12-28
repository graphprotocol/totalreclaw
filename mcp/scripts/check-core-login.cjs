#!/usr/bin/env node
/**
 * No release with a core that cannot sign in. An older core makes the server
 * send the auth key instead, which would hide the old version pin.
 */
let core;
try {
  // The package to check: this one, or the folder that is given (the OpenClaw plugin).
  const from = require('path').resolve(process.argv[2] || __dirname + '/..');
  core = require(require.resolve('@totalreclaw/core', { paths: [from] }));
} catch (err) {
  console.error(`core sign-in check: @totalreclaw/core cannot be loaded (${err.message}).`);
  process.exit(1);
}
if (typeof core.signLogin !== 'function') {
  console.error('core sign-in check: the installed @totalreclaw/core has no signLogin. Pin a release that has it.');
  process.exit(1);
}
console.log('core sign-in check: ok');
