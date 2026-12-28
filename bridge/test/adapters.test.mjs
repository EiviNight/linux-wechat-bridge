import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Duplex, PassThrough } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { backendNames, createBackend, initializeBackend } from '../src/backends.mjs';
import { bindProvenModules, createBridge } from '../src/index.mjs';
import { handleLocalCommand } from '../src/commands.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';

const envs = {
  mock: {},
  dsh: { DSH_PYTHON: '/fixture/python', DSH_API_KEY: 'sdk-fixture' },
  openai: { OPENAI_BASE_URL: 'http://127.0.0.1:1111/v1', OPENAI_MODEL: 'example' },
  astrbot: { ASTRBOT_API_KEY: 'astr-fixture', ASTRBOT_CONFIG_ID: 'text', ASTRBOT_TEXT_ONLY_CONFIRMED: '1' },
  maibot: { MAIBOT_SECRET: 'x'.repeat(32), MAIBOT_TEXT_ONLY_CONFIRMED: '1' },
};
const configFor = (name, extra) => loadConfig({ WECHAT_BRIDGE_TOKEN: 'fixture', BACKEND: name, ...envs[name], ...extra });
const turn = { sessionKey: 'wx_private:secret-peer', messages: [{ senderId: 'secret-peer', text: '你好' }] };
const directory = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'backend-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('registry ignores inactive credentials, invalid SSH options and AGY switches', () => {
  assert.deepEqual([...backendNames].sort(), ['agy', 'astrbot', 'dsh', 'maibot', 'mock', 'openai']);
  for (const name of Object.keys(envs)) {
    const config = configFor(name, { AGY_SSH_PORT: '-1', AGY_SSH_HOST: 'unused', AGY_TIMEOUT_MS: 'bad',
      AGY_SERVICE_DIR: '/fixture', AGY_ENABLE_MEDIA: '1', AGY_ADMIN_OPS: '1',
      WECHAT_ENABLE_TOOLS: '1', WECHAT_GEMINI_QUIET_ENABLED: '1', WECHAT_GEMINI_RELAY_ENABLED: '1',
      ADMIN_QQ_ID: '999' });
    assert.equal(config.adminQqId, '');
    assert.deepEqual(initializeBackend(config), {});
    assert.equal(config.agySshHost, undefined);
    assert.equal(config.remoteEnabled || config.agyMedia || config.agyAdminOps, false);
    assert.equal(config.modelTimeoutMs, 180000);
    assert.equal(config.sendEnabled || config.transferEnabled, false);
  }
  for (const name of ['dsh', 'maibot', 'astrbot', '__proto__', 'constructor', '../agy']) {
    assert.throws(() => loadConfig({ WECHAT_BRIDGE_TOKEN: 'fixture', BACKEND: name }));
  }
  assert.throws(() => configFor('astrbot', { ASTRBOT_BASE_URL: 'http://example.invalid' }));
  assert.throws(() => configFor('maibot', { MAIBOT_SECRET: 'weak' }));
  assert.throws(() => configFor('dsh', { DSH_PYTHON: 'python' }));
});

test('platforms and DSH cannot persist an AGY model change', async () => {
  for (const name of ['dsh', 'maibot', 'astrbot']) {
    const config = configFor(name, { WECHAT_ADMIN_WXIDS: 'owner' });
    const result = await handleLocalCommand({ text: '/model global default', config,
      evt: { senderId: 'owner', chatId: 'owner' }, store: { get: () => ({}) } });
    assert.match(result, /不支持/);
    assert.notEqual(config.model, config.agyModel);
  }
});

test('model, summary and opaque session ID never transfer between adapters', async t => {
  const settings = { SESSION_STORE_PATH: join(await directory(t), 'sessions.json') };
  const first = bindProvenModules(configFor('astrbot', settings));
  first.store.set('wx_private:a', { sessionId: 'old', model: 'other', rollingSummary: 'private' });
  const changed = bindProvenModules(configFor('astrbot', { ...settings, ASTRBOT_CONFIG_ID: 'other' }));
  assert.equal(changed.store.get('wx_private:a').sessionId, null);
  const second = bindProvenModules(configFor('openai', settings));
  const state = second.store.get('wx_private:a');
  assert.equal(state.sessionId, null);
  assert.equal(state.model, null);
  assert.equal(state.rollingSummary, '');
  second.store.set('wx_private:a', { turns: 1 });
  assert.equal(second.store.get('wx_private:a').sessionId, null);
});

test('only the selected adapter receives its own options and remote commands require remote services', async () => {
  for (const name of Object.keys(envs)) {
    const config = configFor(name, { WECHAT_ADMIN_WXIDS: 'owner', AGY_SSH_KEY: 'unused', WECHAT_ENABLE_TOOLS: '1' });
    assert.doesNotMatch(JSON.stringify(config.backendSettings), /wechatBridgeToken|agySsh|toolsEnabled/);
    for (const text of ['/quota', '/memory list', '/好感度']) {
      const reply = await handleLocalCommand({ text, config, evt: { chatId: 'owner', senderId: 'owner' } });
      assert.match(reply, /未启用/);
    }
  }
});

function fakeProcess(onInput) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), pid: 321 });
  child.stdin.once('data', data => onInput(JSON.parse(data), child));
  return child;
}

test('DSH uses a fresh empty home, isolated environment and stdin with no shell', async t => {
  const dir = await directory(t);
  const config = configFor('dsh', { SESSION_STORE_PATH: join(dir, 'sessions.json') });
  const homes = new Set();
  const run = createBackend(config, { spawnImpl(file, args, opts) {
    assert.equal(file, '/fixture/python');
    assert.equal(opts.shell, false);
    assert.equal(opts.detached, true);
    assert.deepEqual(Object.keys(opts.env).sort(), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
    assert.ok(opts.cwd.startsWith(dir));
    assert.equal(opts.cwd, opts.env.HOME);
    homes.add(opts.cwd);
    assert.match(args.at(-1), /dsh\.py$/);
    assert.ok(!args.includes('你好'));
    return fakeProcess((body, child) => {
      assert.equal(body.messages.at(-1).content, '你好');
      assert.equal(body.apiKey, 'sdk-fixture');
      assert.doesNotMatch(JSON.stringify(body.messages), /secret-peer|AGY|sessionId/);
      child.stdout.write('{"text":"收到"}');
      child.emit('close', 0);
    });
  } });
  for (let i = 0; i < 2; i++) assert.equal((await run(turn)).text, '收到');
  assert.equal(homes.size, 2);
  assert.deepEqual(await readdir(dir), []);
});

test('cancelled DSH kills its process group and removes runtime data', async t => {
  const dir = await directory(t);
  const ctrl = new AbortController();
  let child, killed;
  const run = createBackend(configFor('dsh', { SESSION_STORE_PATH: join(dir, 'sessions.json') }), {
    spawnImpl: () => child = fakeProcess(() => ctrl.abort()),
    killGroup(pid, signal) { killed = [pid, signal]; child.emit('close', null); },
  });
  await assert.rejects(run({ ...turn, signal: ctrl.signal }), { name: 'AbortError' });
  assert.deepEqual(killed, [-321, 'SIGKILL']);
  assert.deepEqual(await readdir(dir), []);
});

function sse(frames) {
  const data = Buffer.from(': ping\r\n\r\n' + frames.map(f => 'data: ' + JSON.stringify(f) + '\r\n\r\n').join(''));
  return new Response(new ReadableStream({ start(c) {
    for (let i = 0; i < data.length; i += 7) c.enqueue(data.subarray(i, i + 7));
    c.close();
  } }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}
const head = id => ({ type: 'session_id', session_id: id });
const plain = data => ({ type: 'plain', data, streaming: true, message_id: 'run' });
const end = { type: 'end', message_id: 'run' };

test('AstrBot authenticates, keeps a stable owner, resets and filters non-text SSE frames', async () => {
  const sent = [];
  const run = createBackend(configFor('astrbot'), { fetchImpl: async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:6185/api/v1/chat');
    assert.equal(init.headers.Authorization, 'Bearer astr-fixture');
    assert.equal(init.redirect, 'error');
    assert.doesNotMatch(init.body, /secret-peer|AGY|fixture/);
    const b = JSON.parse(init.body);
    sent.push(b);
    assert.equal(b.config_id, 'text');
    assert.equal(b.message, '你好');
    return sse([head(b.session_id), ...['reasoning', 'tool_call', 'tool_call_result'].map(chain_type =>
      ({ ...plain('hidden'), chain_type })), plain('一'), { type: 'complete', data: '一' }, plain('二'), end]);
  } });
  const first = await run(turn);
  assert.equal(first.text, '一二');
  await run({ ...turn, sessionId: first.sessionId });
  await run({ ...turn, sessionId: first.sessionId, isFreshWindow: true });
  assert.deepEqual(sent[0], sent[1]);
  assert.notEqual(sent[1].session_id, sent[2].session_id);
  assert.notEqual(sent[1].username, sent[2].username);
});

test('AstrBot discards incomplete streams, foreign sessions/runs and private errors', async () => {
  for (const frames of [[head('wrong'), end], [plain('no session'), end], [head('ours'), plain('partial')],
    [head('ours'), { type: 'error', data: 'private' }, end],
    [head('ours'), plain('partial'), { type: 'end' }], [head('ours'), end],
    [head('ours'), plain('partial'), { ...end, message_id: 'other' }]]) {
    const run = createBackend(configFor('astrbot'), { fetchImpl: async () => sse(frames) });
    await assert.rejects(run({ ...turn, sessionId: 'ours' }), e => !/private|partial/.test(e.message));
  }
});

test('AstrBot loopback OpenAPI validates SSE, aborts stalls and never follows redirects', async t => {
  const requests = [];
  const app = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push({ body, path: req.url, auth: req.headers.authorization });
    if (body.message === 'redirect') return res.writeHead(307, { location: '/unexpected' }).end();
    if (body.message === 'wait') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keepalive\n\n');
      return;
    }
    const frames = [head(body.session_id), { type: 'user_message_saved', data: { id: 1 } },
      plain('你好'), { ...plain('隐藏'), chain_type: 'reasoning' }, plain('🌏'),
      { type: 'complete', data: '你好🌏', message_id: 'run' }, end];
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const frame of frames) res.write('data: ' + JSON.stringify(frame) + '\n\n');
    res.end();
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const settings = { ASTRBOT_BASE_URL: 'http://127.0.0.1:' + app.address().port };
  const run = createBackend(configFor('astrbot', settings));
  const ask = text => ({ ...turn, messages: [{ text }], featureContext: 'sensitive-summary' });
  const reply = await run(ask('/reset'));
  assert.equal(reply.text, '你好🌏');
  assert.equal(requests[0].body.message, '微信消息\n/reset');
  assert.equal(requests[0].auth, 'Bearer astr-fixture');
  await assert.rejects(run(ask('redirect')));
  const quick = createBackend(configFor('astrbot', { ...settings, MODEL_TIMEOUT_MS: '250' }));
  await assert.rejects(quick(ask('wait')), { name: 'TimeoutError' });
  assert.deepEqual(requests.map(r => r.path), Array(3).fill('/api/v1/chat'));
});

test('AstrBot serializes turns and retires a resumed session after an incomplete stream', async t => {
  const dir = await directory(t);
  const config = configFor('astrbot', { WECHAT_ALLOWED_PRIVATE: 'p', DEBOUNCE_MS: '1',
    SESSION_STORE_PATH: join(dir, 'sessions.json'), STICKER_CACHE_PATH: join(dir, 'stickers.json') });
  config.wechatBridgePort = 0;
  const calls = [];
  const first = Promise.withResolvers();
  const integrations = bindProvenModules(config, { fetchImpl: async (_, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.message === '1') await first.promise;
    return sse([head(body.session_id), plain('ok'), ...body.message === '2' ? [] : [end]]);
  } });
  const bridge = await createBridge({ config, integrations, envPath: join(dir, 'empty') });
  t.after(() => { first.resolve(); return bridge.shutdown(); });
  await bridge.start();
  const post = async text => {
    const res = await fetch('http://127.0.0.1:' + bridge.server.address().port + '/inbound', {
      method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderId: 'p', chatId: 'p', isGroup: false, messageId: text, text }),
    });
    assert.equal(res.status, 202);
    await res.json();
  };
  await post('1');
  await t.waitFor(() => assert.equal(calls.length, 1));
  await post('2');
  await t.waitFor(() => assert.equal(bridge.getStatus().pendingChats, 0));
  assert.equal(calls.length, 1);
  first.resolve();
  await t.waitFor(() => assert.equal(calls.length, 2));
  await post('3');
  await bridge.shutdown();
  assert.deepEqual(calls.map(c => c.message), ['1', '2', '3']);
  assert.equal(calls[0].session_id, calls[1].session_id);
  assert.notEqual(calls[1].session_id, calls[2].session_id);
});

function maiPeer(reply, valid = true) {
  const mac = data => createHmac('sha256', envs.maibot.MAIBOT_SECRET).update(data).digest('hex');
  return ({ path }) => {
    assert.equal(path, '\0wechat-bridge-mai');
    let nonce;
    const challenge = 'a'.repeat(32);
    return new Duplex({ read() {}, write(data, _, done) {
      const line = data.toString().trim();
      if (!nonce) {
        assert.match(line, /^[0-9a-f]{32}$/);
        nonce = line;
        this.push(challenge + ' ' + (valid ? mac('server:' + nonce + ':' + challenge) : 'bad') + '\n');
      } else {
        const payload = line.slice(65);
        assert.equal(line.slice(0, 64), mac('client:' + challenge + ':' + payload));
        assert.doesNotMatch(payload, /secret-peer|AGY|fixture/);
        const body = JSON.parse(payload);
        assert.equal(body.id, nonce);
        this.push(JSON.stringify(reply(body)) + '\n');
      }
      done();
    } });
  };
}

test('MaiBot refuses unauthenticated peers before text disclosure and rejects foreign replies', async () => {
  for (const valid of [false, true]) {
    let received = false;
    const run = createBackend(configFor('maibot'), { connect: maiPeer(() => {
      received = true;
      return { id: 'wrong', text: 'foreign' };
    }, valid) });
    await assert.rejects(run(turn), /MaiBot/);
    assert.equal(received, valid);
  }
});

for (const name of ['dsh', 'astrbot', 'maibot']) {
  test(name + ' /inbound → queue → adapter → /send isolates routes, strips actions and ignores duplicates', async t => {
    const dir = await directory(t);
    const config = configFor(name, {
      WECHAT_ALLOWED_PRIVATE: 'secret-peer', WECHAT_ALLOWED_GROUPS: 'room@chatroom',
      WECHAT_ENABLE_SEND: '1', DEBOUNCE_MS: '5', SESSION_STORE_PATH: join(dir, 'sessions.json'),
      STICKER_CACHE_PATH: join(dir, 'stickers.json'), MAX_REPLY_CHUNK_CHARS: '10', GROUP_MAX_BUBBLES: '3',
    });
    config.wechatBridgePort = 0;
    const sent = [], calls = [];
    function answer(text) {
      calls.push(text);
      return text + '很长的回复内容需要按顺序分段发送🌏不能串群结束[CTRL:group_add nope@chatroom][NEON_REQ:no][ATTACH_FILE:x]';
    }
    const integrations = bindProvenModules(config, {
      spawnImpl: () => fakeProcess((body, child) => {
        child.stdout.write(JSON.stringify({ text: answer(body.messages.at(-1).content) }));
        child.emit('close', 0);
      }),
      connect: maiPeer(({ id, text, group }) => {
        assert.equal(group, text === '群聊');
        return { id, text: answer(text) };
      }),
      fetchImpl: async (_, init) => {
        const body = JSON.parse(init.body);
        return sse([head(body.session_id), plain(answer(body.message)), end]);
      },
    });
    const client = new WeChatClient({ driverUrl: config.wechatDriverUrl, token: 'fixture', sendEnabled: true,
      fetchImpl: async (url, init) => {
        assert.ok(url.endsWith('/send'));
        sent.push(JSON.parse(init.body));
        return Response.json({ ok: true });
      } });
    const bridge = await createBridge({ config, integrations, client, envPath: join(dir, '.env') });
    t.after(() => bridge.shutdown());
    await bridge.start();
    const post = async body => {
      const res = await fetch('http://127.0.0.1:' + bridge.server.address().port + '/inbound', {
        method: 'POST', body: JSON.stringify(body),
        headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      });
      assert.equal(res.status, 202);
      await res.json();
    };
    const event = { messageId: 'same', chatId: 'secret-peer', senderId: 'secret-peer',
      chatName: '测试', isGroup: false, selfId: 'bot', text: '私聊' };
    await post(event);
    await post(event);
    await post({ ...event, isSelf: true, messageId: 'echo' });
    await post({ ...event, isGroup: true, chatId: 'room@chatroom', isAtSelf: true, text: '群聊' });
    await bridge.shutdown();
    assert.deepEqual(calls.sort(), ['私聊', '群聊'].sort());
    for (const [chatId, text] of [['secret-peer', '私聊'], ['room@chatroom', '群聊']]) {
      const parts = sent.filter(e => e.chatId === chatId).map(e => e.text);
      assert.equal(parts.length, 3);
      assert.equal(parts.join(''), text + '很长的回复内容需要按顺序分段发送🌏不能串群结束');
    }
    assert.equal(sent.length, 6);
    assert.equal(config.allowedGroups.values.has('nope@chatroom'), false);
  });
}
