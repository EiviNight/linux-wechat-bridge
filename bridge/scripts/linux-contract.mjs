// Optional Linux checks with pinned upstream wheels and synthetic loopback peers only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { createBackend } from '../src/backends.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const python = path.resolve(process.argv[2]);
const turn = (sessionKey, text) => ({ sessionKey, messages: [{ text }] });
const config = env => loadConfig({ WECHAT_BRIDGE_TOKEN: 'offline', MODEL_TIMEOUT_MS: '50000', ...env });

test('MaiBot SDK discovers gateway and handles concurrent real Linux sockets, timeout and late reply', async () => {
  const socket = 'wx-' + randomUUID();
  const child = spawn(python, ['-I', '-B', path.join(root, 'bridge/scripts/mai_fixture.py'), socket], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  const finished = once(child, 'exit');
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), finished]);
    assert.equal(String(ready[0]).trim(), 'ready');
    const opts = { BACKEND: 'maibot', MAIBOT_SOCKET: socket, MAIBOT_SECRET: 'x'.repeat(32), MAIBOT_TEXT_ONLY_CONFIRMED: '1' };
    const run = createBackend(config(opts));
    const replies = await Promise.all([run(turn('wx_private:p', '甲')), run(turn('wx_group:g', '乙'))]);
    assert.deepEqual(replies.map(r => r.text), ['甲\n第二条', '乙\n第二条']);
    const quick = createBackend(config({ ...opts, MODEL_TIMEOUT_MS: '150' }));
    await assert.rejects(quick(turn('wx_private:p', 'timeout')), /abort|timeout/i);
  } finally {
    child.stdin.end('\n');
    assert.equal((await finished)[0], 0);
  }
});

test('native DeepSeek Harness CLI with synthetic local inference advertises no tools', async t => {
  const dir = await mkdtemp(path.join(root, '.test-linux-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.url, '/v1/messages');
    assert.equal(req.method, 'POST');
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const events = [
      { type: 'message_start', message: { id: 'synthetic', type: 'message', role: 'assistant',
        model: 'deepseek-flash', content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '离线回答' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
      { type: 'message_stop' },
    ];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const run = createBackend(config({ BACKEND: 'dsh', DSH_PYTHON: python, DSH_API_KEY: 'offline-sdk',
    DSH_BASE_URL: 'http://127.0.0.1:' + server.address().port, SESSION_STORE_PATH: path.join(dir, 'test.json') }));
  assert.equal((await run(turn('wx_private:x', '/permission hello'))).text, '离线回答');
  assert.equal(requests.length, 1);
  assert.ok(JSON.stringify(requests[0].messages).includes('/permission hello'));
  assert.ok(!JSON.stringify(requests).includes(root));
  assert.ok(requests.every(r => !r.tools?.length && !r.functions?.length));
  assert.deepEqual(await readdir(dir), []);
});
