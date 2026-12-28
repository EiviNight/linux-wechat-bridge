import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './bridge/src/config.mjs';
import { WeChatClient } from './bridge/src/wechat-client.mjs';
import { createBridge } from './bridge/src/index.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const dir = await mkdtemp(path.join(root, '.demo-'));
const token = randomUUID();
const host = '127.0.0.1';
const auth = 'Bearer ' + token;
const received = [];

// Use direct sockets, even when the host enables a global HTTP proxy.
function localPost(url, { method, headers, body, signal }) {
  const target = new URL(url);
  const port = target.pathname === '/send' ? driver.address().port : bridge.server.address().port;
  assert.equal(url, 'http://' + host + ':' + port + target.pathname);
  assert.equal(method, 'POST');
  return new Promise((resolve, reject) => {
    const req = http.request(target, { method, headers, signal, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const driver = http.createServer(async (req, res) => {
  if (req.headers.authorization !== auth || req.method !== 'POST' || req.url !== '/send') {
    res.writeHead(403).end();
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  received.push(JSON.parse(Buffer.concat(chunks)));
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ ok: true }));
});

let bridge;
try {
  driver.listen(0, host);
  await once(driver, 'listening');
  // No .env or process configuration. Only this ephemeral fake driver can receive the reply.
  const config = loadConfig({
    BACKEND: 'mock', WECHAT_BRIDGE_TOKEN: token,
    WECHAT_DRIVER_URL: 'http://' + host + ':' + driver.address().port,
    WECHAT_ENABLE_SEND: '1', WECHAT_ALLOWED_PRIVATE: 'demo', DEBOUNCE_MS: '10',
    SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    STICKER_CACHE_PATH: path.join(dir, 'stickers.json'),
  });
  config.wechatBridgePort = 0;
  const client = new WeChatClient({ driverUrl: config.wechatDriverUrl, token, sendEnabled: true, fetchImpl: localPost });
  bridge = await createBridge({ config, client, envPath: path.join(dir, '.env') });
  await bridge.start();
  const event = {
    chatId: 'demo', chatName: '演示用户', senderId: 'demo', isGroup: false,
    messageId: 'demo-1', timestamp: Date.now(), text: '你好，微信桥！',
  };
  console.log('模拟驱动 → /inbound   ' + event.text);
  const result = await localPost('http://' + host + ':' + bridge.server.address().port + '/inbound', {
    method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(event), redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  assert.equal(result.status, 202);
  assert.equal((await result.json()).accepted, true);
  console.log('已接收 → 会话队列 → mock');
  // Drain the real debounce buffer, queue and HTTP delivery before checking the receipt.
  await bridge.shutdown();
  assert.deepEqual(received, [{
    chatId: event.chatId, chatName: event.chatName, isGroup: false, text: '本地模拟回复：' + event.text,
  }]);
  console.log('/send → 模拟驱动      ' + received[0].text);
} finally {
  await bridge?.shutdown();
  driver.closeAllConnections();
  if (driver.listening) await new Promise(resolve => driver.close(resolve));
  await rm(dir, { recursive: true, force: true });
}
console.log('演示通过，收到 1 条模拟回复，临时目录已清理。');
