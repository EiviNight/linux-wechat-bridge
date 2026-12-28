import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
const dir = await mkdtemp(path.join(root, '.test-node-'));
try {
  const env = { TEMP: dir, TMP: dir, TMPDIR: dir, NO_PROXY: '127.0.0.1', PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of ['PATH', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const files = (await readdir(path.join(root, 'bridge/test'))).filter(name => name.endsWith('.test.mjs'));
  const result = spawnSync(process.execPath, [
    '--import', './bridge/scripts/offline.mjs', '--test', '--test-reporter=spec',
    ...files.map(name => 'bridge/test/' + name),
    'tests/video-preload.mjs', 'tests/video-bridge.mjs', 'settings/settings.test.mjs',
  ], { cwd: root, stdio: 'inherit', env, windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
