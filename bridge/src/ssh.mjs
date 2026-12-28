import { createHash } from 'node:crypto';

export function buildSshBaseArgs({ host, user, port = 22, identityFile = '', knownHostsFile = '', multiplex = true, connectTimeout = 10, keepAlive = false }) {
  const args = [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `ConnectTimeout=${connectTimeout}`,
    '-p', String(port),
  ];
  if (keepAlive) {
    args.push('-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3');
  }
  if (multiplex && process.platform !== 'win32') {
    args.push('-o', 'ControlMaster=auto', '-o', 'ControlPath=/tmp/wechat-ssh-%C', '-o', 'ControlPersist=10m');
  }
  if (identityFile) args.push('-i', identityFile);
  if (knownHostsFile) args.push('-o', `UserKnownHostsFile=${knownHostsFile}`);
  args.push('--', `${user}@${host}`);
  return args;
}

export function sessionDirSlug(sessionKey) {
  if (!sessionKey) return '';
  return createHash('sha256').update(String(sessionKey)).digest('hex').slice(0, 12);
}
