// Loaded by the offline test runner before any application imports.
import net from 'node:net';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

if (process.env.NODE_TEST_CONTEXT) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if ((options?.host ?? args[1]) !== '127.0.0.1') throw new Error('Offline tests require loopback');
    return connect.apply(this, args);
  };
  for (const api of [dns, dns.promises]) {
    const lookup = api.lookup;
    api.lookup = (host, ...args) => {
      if (host !== '127.0.0.1') throw new Error('Offline tests prohibit DNS');
      return lookup(host, ...args);
    };
  }
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
    const original = childProcess[method];
    childProcess[method] = function (file, ...args) {
      if (!/^(?:\/usr\/bin\/)?ff(?:mpeg|probe)$/.test(file) &&
          !(/^python3?$/.test(file) && args[0]?.[0] === '-I')) throw new Error('Unexpected test subprocess');
      return original.call(this, file, ...args);
    };
  }
  syncBuiltinESMExports();
}
