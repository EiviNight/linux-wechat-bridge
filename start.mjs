import { fileURLToPath } from 'node:url';
import { main } from './bridge/src/index.mjs';

// Keep .env and relative data paths identical for npm and node launches.
process.chdir(fileURLToPath(new URL('.', import.meta.url)));
main().catch(error => {
  console.error('[wechat-bridge] 启动失败', error.message);
  process.exitCode = 1;
});
