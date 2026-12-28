import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, isAdminWx, isChatAllowed } from '../src/config.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { handleLocalCommand, executeControlDirectives } from '../src/commands.mjs';
import { splitIntoBubbles } from '../src/splitter.mjs';

const configFor = extra => loadConfig({ WECHAT_BRIDGE_TOKEN: 'test-secret', ...extra });
const eventFor = extra => ({ messageId: 'm1', chatId: 'owner', chatName: 'Owner', isGroup: false, senderId: 'owner', senderName: 'Owner', selfId: 'self', isSelf: false, isFileHelper: false, isAtSelf: false, localType: 1, text: 'hello', quotedText: '', timestamp: Date.now(), ...extra });

test('loadConfig requires a non-empty authentication token', () => {
  assert.throws(() => loadConfig({}));
  assert.throws(() => loadConfig({ WECHAT_BRIDGE_TOKEN: '' }));
});

test('loadConfig provides shared defaults and parsed sets', () => {
  const c = configFor();
  assert.equal(c.wechatDriverUrl, 'http://127.0.0.1:18866');
  assert.equal(c.wechatBridgeHost, '127.0.0.1');
  assert.equal(c.wechatBridgePort, 18867);
  assert.deepEqual(c.adminWxIds, new Set());
  assert.equal(c.allowedPrivate.allowAll, false);
  assert.deepEqual(c.allowedPrivate.values, c.adminWxIds);
  assert.equal(c.allowedGroups.values.size, 0);
  assert.deepEqual(c.wakeWords, []);
  assert.equal(c.debounceMs, 8000);
  assert.equal(c.maxContextTokens, 120000);
  assert.equal(c.maxConcurrency, 3);
  assert.equal(c.groupMaxBubbles, 2);
  assert.equal(c.heartflowJudgeModel, 'Qwen/Qwen3-8B');
  assert.equal(c.agyModel, 'gemini-helium-medium');
});

test('loadConfig parses explicit allowlists and normalizes wake words', () => {
  const c = configFor({ WECHAT_ADMIN_WXIDS: 'owner,second', WECHAT_ALLOWED_PRIVATE: '*', WECHAT_ALLOWED_GROUPS: 'g1,g2', WECHAT_SELF_NAMES: 'GEMINI,猫猫', WECHAT_BRIDGE_PORT: '19999' });
  assert.deepEqual(c.adminWxIds, new Set(['owner', 'second']));
  assert.equal(c.allowedPrivate.allowAll, true);
  assert.deepEqual(c.allowedGroups.values, new Set(['g1', 'g2']));
  assert.deepEqual(c.wakeWords, ['gemini', '猫猫']);
  assert.equal(c.wechatBridgePort, 19999);
});

test('isAdminWx distinguishes owner, stranger and filehelper', () => {
  const c = configFor({ WECHAT_ADMIN_WXIDS: 'owner,filehelper' });
  assert.equal(isAdminWx(c, 'owner'), true);
  assert.equal(isAdminWx(c, 'stranger'), false);
  assert.equal(isAdminWx(c, 'filehelper', true), true);
});

test('isChatAllowed isolates private and group allowlists', () => {
  const c = configFor({ WECHAT_ADMIN_WXIDS: 'owner', WECHAT_ALLOWED_PRIVATE: 'owner', WECHAT_ALLOWED_GROUPS: 'g1' });
  assert.equal(isChatAllowed(c, eventFor()), true);
  assert.equal(isChatAllowed(c, eventFor({ chatId: 'stranger', senderId: 'stranger' })), false);
  assert.equal(isChatAllowed(c, eventFor({ chatId: 'g1', isGroup: true, senderId: 'stranger' })), true);
  assert.equal(isChatAllowed(c, eventFor({ chatId: 'g2', isGroup: true })), false);
  assert.equal(isChatAllowed(c, eventFor({ chatId: 'owner', isGroup: true })), false);
  const open = configFor({ WECHAT_ALLOWED_PRIVATE: '*', WECHAT_ALLOWED_GROUPS: '*' });
  assert.equal(isChatAllowed(open, eventFor({ chatId: 'any', senderId: 'any' })), true);
  assert.equal(isChatAllowed(open, eventFor({ chatId: 'any-group', isGroup: true })), true);
});

function mockClient(limit = 3) {
  const calls = [];
  const client = new WeChatClient({ sendEnabled: true,
    driverUrl: 'http://driver.test:18866', token: 'test-secret', recentMessagesLimit: limit,
    fetchImpl: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      calls.push({ path: url.pathname, method: init.method || 'GET', headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : undefined });
      return new Response(JSON.stringify(url.pathname === '/chats' ? { chats: [{ chatId: 'owner' }] } : { ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
  });
  return { client, calls };
}

test('WeChatClient ring buffers are bounded and isolated by session', () => {
  const { client } = mockClient();
  for (let i = 0; i < 5; i++) client.recordIncoming(eventFor({ messageId: `m${i}`, text: `message-${i}` }));
  const recent = client.getRecent('wx_private:owner', 20);
  assert.equal(recent.length, 3);
  assert.deepEqual(recent.map(item => item.text), ['message-2', 'message-3', 'message-4']);
  assert.equal(recent[0].userId, 'owner');
  assert.equal(recent[0].sessionKey, 'wx_private:owner');
  assert.deepEqual(recent[0].attachments, []);
  client.recordIncoming(eventFor({ chatId: 'owner', isGroup: true, text: 'group message' }));
  assert.equal(client.getRecent('wx_group:owner').length, 1);
  assert.equal(client.getRecent('wx_private:owner').length, 3);
  client.recordOutgoing({ sessionKey: 'wx_private:owner', chatId: 'owner', isGroup: false, selfId: 'self', text: 'reply' });
  assert.equal(client.getRecent('wx_private:owner', 1)[0].text, 'reply');
  assert.equal(client.getRecent('wx_private:owner', 20).length, 3);
});

test('WeChatClient uses authenticated driver HTTP endpoints', async () => {
  const { client, calls } = mockClient();
  await client.getHealth();
  await client.getChats();
  await client.sendText({ chatId: 'owner', chatName: 'Owner', isGroup: false, text: 'hello' });
  await client.sendImage({ chatId: 'owner', chatName: 'Owner', isGroup: false, imagePath: '/tmp/sticker.png' });
  await client.sendSticker({ chatId: 'owner', chatName: 'Owner', isGroup: false, imagePath: '/tmp/sticker.jpg' });
  await client.sendFile({ chatId: 'owner', chatName: 'Owner', isGroup: false, filePath: '/tmp/report.txt' });
  await client.setDryRun(true);
  assert.deepEqual(calls.map(call => [call.method, call.path]), [['GET', '/health'], ['GET', '/chats'], ['POST', '/send'], ['POST', '/send'], ['POST', '/send'], ['POST', '/send'], ['POST', '/config']]);
  for (const call of calls) assert.equal(call.headers.get('authorization'), 'Bearer test-secret');
  assert.equal(calls[2].body.text, 'hello');
  assert.equal(calls[2].body.chatId, 'owner');
  assert.equal(calls[3].body.imagePath, '/tmp/sticker.png');
  assert.equal(calls[3].body.asSticker, undefined);
  assert.equal(calls[4].body.imagePath, '/tmp/sticker.jpg');
  assert.equal(calls[4].body.asSticker, true);
  assert.equal(calls[5].body.filePath, '/tmp/report.txt');
  assert.deepEqual(calls[6].body, { dryRun: true });
});

test('WeChatClient surfaces driver HTTP failures', async () => {
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://driver.test', token: 'test-secret', fetchImpl: async () => new Response('unavailable', { status: 503 }) });
  await assert.rejects(
    () => client.sendText({ chatId: 'owner', isGroup: false, text: 'hello' }),
    /HTTP 503.*unavailable/
  );
  const bizFail = new WeChatClient({ sendEnabled: true, driverUrl: 'http://driver.test', token: 'test-secret', fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'bad target' }), { status: 200 }) });
  await assert.rejects(
    () => bizFail.sendText({ chatId: 'owner', chatName: 'Owner', isGroup: false, text: 'hello' }),
    /rejected/
  );
  const { client: iso } = mockClient();
  iso.recordIncoming({ chatId: 'g1', isGroup: true, senderId: 'u1', text: 'hi', sessionKey: 'wx_private:owner' });
  assert.equal(iso.getRecent('wx_private:owner', 10).length, 0);
  assert.equal(iso.getRecent('wx_group:g1', 10).length, 1);
  iso.clearRecent('wx_group:g1');
  assert.equal(iso.getRecent('wx_group:g1', 10).length, 0);
});

test('splitIntoBubbles splits short single-newline conversational lines but preserves structured lists', () => {
  const chat = '正在挥动香蕉画笔给助手画小猫，稍等一下下喵~\n画好啦！一只正在反重力飘飘的小奶猫，助手快收好喵';
  assert.deepEqual(splitIntoBubbles(chat, { maxBubbles: 2, maxChunkChars: 240 }), [
    '正在挥动香蕉画笔给助手画小猫，稍等一下下喵~',
    '画好啦！一只正在反重力飘飘的小奶猫，助手快收好喵',
  ]);
  const list = '1. 第一项\n2. 第二项';
  assert.deepEqual(splitIntoBubbles(list, { maxBubbles: 2, maxChunkChars: 240 }), [list]);
});

const OWNER = 'wxid_demo_contact_1';
async function commandFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wechat-commands-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const envPath = path.join(dir, '.env');
  await writeFile(envPath, 'WECHAT_ALLOWED_GROUPS=g1\n', 'utf8');
  const config = configFor({ WECHAT_ADMIN_WXIDS: `${OWNER},filehelper`, WECHAT_ALLOWED_GROUPS: 'g1' });
  const { client, calls } = mockClient();
  const data = new Map();
  const store = {
    get: key => data.get(key), set: (key, value) => data.set(key, value),
    delete: key => data.delete(key), reset: key => data.delete(key),
    save: async () => {}, entries: () => data.entries(), size: 0
  };
  const args = {
    evt: eventFor({ senderId: OWNER, chatId: OWNER }), sessionKey: `wx_private:${OWNER}`, config, store, wechatClient: client,
    getStatus: () => ({ model: config.agyModel, transport: 'wechat', pendingChats: 0, activeRequests: 0 }),
    heartflow: { getStatus: () => ({ enabled: true }), reset: () => {}, resetAll: () => {} },
    envPath, onSessionReset: async () => {}
  };
  return { config, calls, envPath, run: (text, evt = args.evt) => handleLocalCommand({ ...args, text, evt }) };
}

function nonempty(value) { assert.equal(typeof value, 'string'); assert.ok(value.trim().length > 0); }

test('handleLocalCommand provides help and status; ordinary text is not a command', async t => {
  const f = await commandFixture(t);
  nonempty(await f.run('/help'));
  nonempty(await f.run('/帮助'));
  nonempty(await f.run('/status'));
  assert.equal(await f.run('hello there'), null);
});

test('handleLocalCommand lists, adds and deletes allowed groups persistently', async t => {
  const f = await commandFixture(t);
  const initial = await f.run('/group list');
  nonempty(initial);
  assert.match(initial, /g1/);
  nonempty(await f.run('/group add g2@chatroom'));
  assert.ok(f.config.allowedGroups.values.has('g2@chatroom'));
  assert.match(await readFile(f.envPath, 'utf8'), /g2@chatroom/);
  nonempty(await f.run('/group del g2@chatroom'));
  assert.equal(f.config.allowedGroups.values.has('g2@chatroom'), false);
  assert.doesNotMatch(await readFile(f.envPath, 'utf8'), /g2@chatroom/);
});

test('handleLocalCommand toggles dryrun and queries chats', async t => {
  const f = await commandFixture(t);
  nonempty(await f.run('/dryrun on'));
  nonempty(await f.run('/dryrun off'));
  nonempty(await f.run('/chats'));
  assert.deepEqual(f.calls.filter(call => call.path === '/config').map(call => call.body.dryRun), [true, false]);
  assert.ok(f.calls.some(call => call.path === '/chats'));
});

test('handleLocalCommand denies non-admin commands without mutations or driver calls', async t => {
  const f = await commandFixture(t);
  const stranger = eventFor({ chatId: 'stranger', senderId: 'stranger' });
  const before = await readFile(f.envPath, 'utf8');
  for (const command of ['/help', '/status', '/group add forbidden', '/dryrun on', '/chats']) {
    nonempty(await f.run(command, stranger));
  }
  assert.equal(f.config.allowedGroups.values.has('forbidden'), false);
  assert.equal(f.calls.length, 0);
  assert.equal(await readFile(f.envPath, 'utf8'), before);
});

test('admin can delete stickers in group via command or [CTRL:sticker del last] while strangers cannot', async t => {
  const f = await commandFixture(t);
  const deleted = [];
  const stickerVault = {
    items: [{ id: 'stk_999999999999', lastUsedAt: 100 }],
    deleteItem: id => { deleted.push(id); return { ok: id === 'stk_999999999999', removed: 1 }; },
    getStats: () => ({ enabled: true, total: 1, pinnedCount: 0, stolenCount: 0, packCount: 0, packs: [] }),
  };
  const ownerGroupEvt = { senderId: OWNER, chatId: 'g1@chatroom', isGroup: true };
  const strangerGroupEvt = { senderId: 'stranger', chatId: 'g1@chatroom', isGroup: true };
  assert.deepEqual(
    await executeControlDirectives({
      controls: [{ action: 'sticker', args: ['del', 'last'] }],
      evt: strangerGroupEvt, sessionKey: 'wx_group:g1@chatroom',
      config: f.config, store: f.store, wechatClient: f.client,
      envPath: f.envPath, stickerVault, lastSentStickerId: 'stk_999999999999'
    }),
    []
  );
  assert.equal(deleted.length, 0);
  const notes = await executeControlDirectives({
    controls: [{ action: 'sticker', args: ['del', 'last'] }],
    evt: ownerGroupEvt, sessionKey: 'wx_group:g1@chatroom',
    config: f.config, store: f.store, wechatClient: f.client,
    envPath: f.envPath, stickerVault, lastSentStickerId: 'stk_999999999999'
  });
  assert.equal(deleted.length, 1);
  assert.match(notes[0], /永久删除/);
});

test('WeChatClient resolveMedia posts to /media/resolve and recordIncoming preserves attachments', async () => {
  const { client, calls } = mockClient();
  client.recordIncoming({
    chatId: 'g1@chatroom',
    isGroup: true,
    messageId: 'g1@chatroom:42',
    serverId: '123456789',
    senderId: 'u1',
    senderName: '群友A',
    text: '[图片]',
    attachments: [{ type: 'image', svrId: '123456789', localId: 42 }],
    quotedAttachment: { type: 'file', svrId: '987654321', filename: 'doc.pdf' },
  });
  const recent = client.getRecent('wx_group:g1@chatroom', 5);
  assert.equal(recent.length, 1);
  assert.equal(recent[0].serverId, '123456789');
  assert.deepEqual(recent[0].attachments, [{ type: 'image', svrId: '123456789', localId: 42 }]);
  assert.deepEqual(recent[0].quotedAttachment, { type: 'file', svrId: '987654321', filename: 'doc.pdf' });

  await client.resolveMedia({ chatId: 'g1@chatroom', svrId: '123456789', kind: 'image' });
  const call = calls.find(c => c.path === '/media/resolve');
  assert.ok(call);
  assert.equal(call.body.chatId, 'g1@chatroom');
  assert.equal(call.body.svrId, '123456789');
  assert.equal(call.body.kind, 'image');
});

test('WeChatClient retries text once on 429 retryAfterSec but never retries stickers', async () => {
  let textAttempts = 0;
  const textClient = new WeChatClient({ sendEnabled: true,
    driverUrl: 'http://driver.test',
    token: 'test-secret',
    fetchImpl: async () => {
      textAttempts++;
      if (textAttempts === 1) {
        return new Response(JSON.stringify({ ok: false, code: 'rate_limited', retryAfterSec: 0.05, error: 'Rate limit' }), { status: 429 });
      }
      return new Response(JSON.stringify({ ok: true, confirmedInDb: true }), { status: 200 });
    },
  });
  const res = await textClient.sendText({ chatId: 'g1@chatroom', chatName: '群1', isGroup: true, text: 'hi' });
  assert.equal(res.ok, true);
  assert.equal(textAttempts, 2);

  let stickerAttempts = 0;
  const stickerClient = new WeChatClient({ sendEnabled: true,
    driverUrl: 'http://driver.test',
    token: 'test-secret',
    fetchImpl: async () => {
      stickerAttempts++;
      return new Response(JSON.stringify({ ok: false, code: 'rate_limited', retryAfterSec: 0.05, error: 'Rate limit' }), { status: 429 });
    },
  });
  await assert.rejects(
    () => stickerClient.sendSticker({ chatId: 'g1@chatroom', chatName: '群1', isGroup: true, imagePath: '/tmp/a.gif' }),
    /HTTP 429/
  );
  assert.equal(stickerAttempts, 1);
});

test('fetchWeChatStickerBuffer enforces Tencent CDN allowlist and decrypts AES-128-CBC stickers', async () => {
  const { fetchWeChatStickerBuffer } = await import('../src/media.mjs');
  const { createCipheriv } = await import('node:crypto');
  await assert.rejects(
    () => fetchWeChatStickerBuffer({ cdnUrl: 'http://127.0.0.1/evil.png' }, { fetchImpl: async () => new Response(Buffer.alloc(32)) }),
    /disallowed URL/i
  );
  const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(128, 1)]);
  const okPlain = await fetchWeChatStickerBuffer(
    { cdnUrl: 'https://wxapp.tc.qq.com/275/20304/stodownload?m=abc' },
    { fetchImpl: async () => new Response(pngBytes, { status: 200 }) }
  );
  assert.equal(okPlain.contentType, 'image/png');
  assert.deepEqual(okPlain.buffer, pngBytes);

  const keyHex = '80000000000000000712aabbccddeeff';
  const key = Buffer.from(keyHex, 'hex');
  const cipher = createCipheriv('aes-128-cbc', key, key);
  const encBytes = Buffer.concat([cipher.update(pngBytes), cipher.final()]);
  const okEnc = await fetchWeChatStickerBuffer(
    { encryptUrl: 'https://vweixinf.tc.qq.com/110/20402/stodownload?m=enc', aesKey: keyHex },
    { fetchImpl: async () => new Response(encBytes, { status: 200 }) }
  );
  assert.equal(okEnc.contentType, 'image/png');
  assert.deepEqual(okEnc.buffer, pngBytes);
});
