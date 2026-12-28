// Exercise the real entry point with an empty environment and a fresh local store.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const host = '127.0.0.1';
const probe = createServer().listen(0, host);
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(resolve => probe.close(resolve));
const dir = await mkdtemp(path.join(root, '.test-start-'));
const token = randomUUID();
const child = spawn(process.execPath, ['start.mjs'], {
  cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: dir, TMPDIR: dir, TMP: dir, TEMP: dir, WECHAT_ENV_PATH: path.join(dir, 'absent.env'),
    WECHAT_BRIDGE_TOKEN: token, WECHAT_BRIDGE_PORT: String(port),
    SESSION_STORE_PATH: path.join(dir, 'sessions.json'), STICKER_CACHE_PATH: path.join(dir, 'stickers.json') },
});
const finished = once(child, 'close');
const deadline = setTimeout(() => child.kill('SIGKILL'), 15000);
try {
  const [line] = await Promise.race([once(child.stdout, 'data'), finished]);
  assert.ok(String(line).includes('listening on ' + host + ':' + port));
  for (const authorized of [false, true]) {
    const req = request({ host, port, path: '/health', agent: false, signal: AbortSignal.timeout(3000),
      headers: authorized ? { Authorization: 'Bearer ' + token } : {} });
    req.end();
    const [res] = await once(req, 'response');
    res.resume();
    assert.equal(res.statusCode, authorized ? 200 : 401);
  }
} finally {
  child.kill('SIGTERM');
  const [code] = await finished;
  clearTimeout(deadline);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  if (process.platform === 'linux') assert.equal(code, 0);
}
console.log('start.mjs mock /health 401 → 200，已退出并清理临时目录。');
