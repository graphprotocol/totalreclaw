// Preload for run-built-commands.mjs: no connection leaves this machine.
import net from 'node:net';

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object'
    ? (first.path ? undefined : first.host ?? 'localhost')
    : /^\d+$/.test(String(first)) ? (typeof args[1] === 'string' ? args[1] : 'localhost') : undefined;
  if (host !== undefined && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    process.stderr.write(`\nBLOCKED-NETWORK ${host}\n`);
    throw new Error(`blocked network call to ${host}`);
  }
  return connect.apply(this, args);
};
