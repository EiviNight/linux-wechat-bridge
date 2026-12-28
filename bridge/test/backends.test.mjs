import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { parseEnv } from 'node:util';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, isChatAllowed } from '../src/config.mjs';
import { trustedOwner } from '../src/commands.mjs';
import { createBackend } from '../src/backends.mjs';
import { createBridge } from '../src/index.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { MessageArchive } from '../src/message-archive.mjs';

const configFor = env => loadConfig({ WECHAT_BRIDGE_TOKEN: 'fixture', ...env });
const inbound = { isGroup: false, senderId: 'peer', chatId: 'peer', chatName: '示例',
  selfId: 'bot', messageId: 'm1', text: '第一条' };

test('shipped example requires a token and grants no default access', async () => {
  const env = parseEnv(await readFile(new URL('../../.env.example', import.meta.url), 'utf8'));
  assert.throws(() => loadConfig(env), /WECHAT_BRIDGE_TOKEN/);
  const config = loadConfig({ ...env, WECHAT_BRIDGE_TOKEN: 'fixture' });
  assert.equal(config.backend, 'mock');
  assert.equal(config.adminWxIds.size + config.transferSenders.size, 0);
  assert.equal(config.allowedGroups.values.size + config.allowedPrivate.values.size, 0);
  for (const key of ['sendEnabled', 'transferEnabled', 'toolsEnabled', 'remoteEnabled',
    'agyAdminOps', 'agyMedia', 'heartflowEnabled', 'stickerVaultEnabled', 'stickerStealEnabled']) {
    assert.equal(config[key], false, key);
  }
  assert.equal(isChatAllowed(config, inbound), false);
  assert.equal(isChatAllowed(config, { ...inbound, isGroup: true }), false);
  assert.equal(env.WECHAT_DRY_RUN, 'true');
  assert.equal(env.WECHAT_DRIVER_ALLOWED_CHATS, '');
  assert.deepEqual(config.videoEnv, {
    WECHAT_VIDEO_PRELOAD_PRIVATE: '1', WECHAT_VIDEO_PRELOAD_GROUP: '1',
    WECHAT_VIDEO_ALLOW_CLICK: '1', WECHAT_AUTO_LOAD_VIDEO: '0',
  });
  assert.equal(env.WECHAT_VIDEO_HISTORY, '0');
  assert.equal(env.WECHAT_VIDEO_NAVIGATE, '0');
  assert.equal(env.WECHAT_ALLOW_AVATAR_DOWNLOAD, '0');
});

async function server(t, handler) {
  const requests = [];
  const app = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const item = { path: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks)) };
    requests.push(item);
    res.setHeader('Content-Type', 'application/json');
    handler(item, res);
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); }));
  return { requests, url: 'http://127.0.0.1:' + app.address().port };
}

async function start(t, options = {}, prepare) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bridge-test-'));
  let bridge;
  t.after(async () => {
    try { await bridge?.shutdown(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const config = configFor({ ...options, DEBOUNCE_MS: '5',
    SESSION_STORE_PATH: path.join(dir, 'sessions.json'), STICKER_CACHE_PATH: path.join(dir, 'stickers.json') });
  config.wechatBridgePort = 0;
  prepare?.(dir);
  bridge = await createBridge({ config, envPath: path.join(dir, '.env') });
  await bridge.start();
  const base = 'http://127.0.0.1:' + bridge.server.address().port;
  const post = (data, route = '/inbound', auth = 'fixture') => fetch(base + route, {
    method: 'POST', headers: { Authorization: 'Bearer ' + auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  return { base, post, bridge };
}

test('two live mock bridges isolate group preload, dedupe and cancel before resolving', async t => {
  const driver = await server(t, (_, res) => res.end('{"ok":false,"code":"not_found"}'));
  const room = 'demo@chatroom';
  const common = { WECHAT_ALLOWED_GROUPS:room, WECHAT_DRIVER_URL:driver.url, WECHAT_VIDEO_ALLOW_CLICK:'0' };
  const enabled = await start(t, common);
  const disabled = await start(t, {...common, WECHAT_VIDEO_PRELOAD_GROUP:'0'});
  const event = {...inbound, chatId:room, isGroup:true, isSelf:false, text:'', timestamp:Date.now(),
    localType:43, serverId:'101', attachments:[{type:'video',svrId:'101',localId:1}]};
  for (const bridge of [enabled,disabled]) {
    assert.equal((await bridge.post(event)).status,202);
    assert.equal((await bridge.post({...event,messageId:'duplicate'})).status,202);
  }
  await enabled.post({...event, messageId:'m2', serverId:'102', attachments:[]});
  await enabled.post({...event, messageId:'m3', serverId:'103', localType:10000,
    text:'撤回了一条消息', eventType:'revoke', revokedServerId:'102', attachments:[]});
  await new Promise(resolve=>setTimeout(resolve,2100));
  assert.deepEqual(driver.requests.map(({path,body})=>[path,body.chatId,body.svrId,body.kind]),
    [['/media/resolve',room,'101','video']]);
});

test('production defaults deny actions, roles and chats even with stale SSH settings', async () => {
  const c = configFor({ AGY_SSH_HOST: 'offline.invalid', AGY_SERVICE_DIR: '/test' });
  assert.equal(c.backend, 'mock');
  assert.equal(c.adminQqId, '');
  assert.equal(c.adminWxIds.size, 0);
  for (const key of ['sendEnabled', 'transferEnabled', 'remoteEnabled', 'toolsEnabled', 'agyAdminOps',
    'agyMedia', 'heartflowEnabled', 'stickerStealEnabled', 'stickerVaultEnabled']) assert.equal(c[key], false);
  assert.equal(isChatAllowed(c, inbound), false);
  assert.equal(isChatAllowed(c, { ...inbound, isGroup: true }), false);
  assert.equal(trustedOwner(c, { ...inbound, isOwner: true }), false);
  let calls = 0;
  const client = new WeChatClient({ driverUrl: c.wechatDriverUrl, token: 'fake', fetchImpl: () => { calls++; } });
  for (const endpoint of ['/send', '/config', '/media/load-video', '/claim_transfer']) {
    await assert.rejects(client.request(endpoint, {}), /disabled/);
  }
  assert.equal(calls, 0);
});

test('configured identities cannot grant a different private route, pat or payment admin rights', () => {
  const config = configFor({ WECHAT_ADMIN_WXIDS: 'peer', WECHAT_ALLOWED_PRIVATE: 'peer' });
  assert.equal(trustedOwner(config, inbound), true);
  assert.equal(isChatAllowed(config, { ...inbound, chatId: 'other' }), false);
  assert.equal(isChatAllowed(config, { ...inbound, senderId: 'other' }), false);
  for (const changes of [{ pat: {} }, { wcpay: {} }, { chatId: 'other' }, { senderId: 'other', isOwner: true }]) {
    assert.equal(trustedOwner(config, { ...inbound, ...changes }), false);
  }
});

test('invalid backend and endpoints fail at startup without probing them', () => {
  for (const [backend, key] of [['openai','OPENAI_API_KEY'], ['dsh','DSH_API_KEY'],
    ['maibot','MAIBOT_SECRET'], ['astrbot','ASTRBOT_API_KEY'], ['mock','SILICONFLOW_API_KEY']]) {
    assert.throws(() => configFor({BACKEND:backend, [key]:'fixture'}), /separate bridge/);
  }
  for (const env of [{ BACKEND: 'typo' }, { BACKEND: 'agy' }, { BACKEND: 'openai' },
    { BACKEND: 'openai', OPENAI_BASE_URL: 'https://model.invalid/v1' },
    { BACKEND: 'openai', OPENAI_BASE_URL: 'http://model.invalid/v1', OPENAI_MODEL: 'test' },
    { WECHAT_DRIVER_URL: 'https://user@example.invalid' }, { WECHAT_BRIDGE_HOST: '0.0.0.0' },
    { WECHAT_ENABLE_SEND: 'sometimes' }]) assert.throws(() => configFor(env));
});

test('HTTP authentication, ignored chats, disabled tools and disabled send never reach the driver', async t => {
  const driver = await server(t, (_, res) => res.end('{}'));
  const { base, post, bridge } = await start(t, { WECHAT_DRIVER_URL: driver.url, WECHAT_ALLOWED_PRIVATE: 'peer' });
  assert.equal((await fetch(base + '/health')).status, 401);
  assert.equal((await fetch(base + '/health', { headers: { authorization: 'Bearer fixture' } })).status, 200);
  assert.equal((await post(inbound, '/inbound', 'bad')).status, 401);
  assert.equal((await post({}, '/internal/tool')).status, 403);
  assert.equal((await post({})).status, 400);
  assert.equal((await (await post({ ...inbound, chatId: 'other' })).json()).ignored, true);
  assert.equal((await post(inbound)).status, 202);
  await bridge.shutdown();
  assert.deepEqual(driver.requests, []);
});

test('OpenAI HTTP uses the configured model and bounded dialogue, ignoring model actions and duplicate events', async t => {
  const service = await server(t, (req, res) => {
    if (req.path === '/send') return res.end('{"ok":true}');
    res.end(JSON.stringify({ choices: [{ message: {
      content: '收到[CTRL:group_add forbidden@chatroom][ATTACH_FILE:hidden.txt][NEON_REQ:task]',
    } }], usage: { prompt_tokens: 10, total_tokens: 12 } }));
  });
  const { post, bridge } = await start(t, {
    WECHAT_DRIVER_URL: service.url, WECHAT_ENABLE_SEND: '1', WECHAT_ADMIN_WXIDS: 'peer',
    WECHAT_ALLOWED_PRIVATE: 'peer', BACKEND: 'openai', OPENAI_BASE_URL: service.url + '/v1/',
    OPENAI_API_KEY: 'model-fixture', OPENAI_MODEL: 'local-model',
  });
  await post(inbound);
  await post(inbound);
  await t.waitFor(() => assert.equal(service.requests.length, 2));
  assert.equal((await (await post({ ...inbound, isGroup: true, chatId: 'forbidden@chatroom' })).json()).ignored, true);
  await post({ ...inbound, messageId: 'm2', text: '第二条', quotedText: '引用测试' });
  await bridge.shutdown();
  assert.deepEqual(service.requests.map(r => r.path), ['/v1/chat/completions', '/send', '/v1/chat/completions', '/send']);
  const [first, sent, next] = service.requests;
  assert.equal(first.auth, 'Bearer model-fixture');
  assert.equal(first.body.model, 'local-model');
  assert.equal(first.body.stream, false);
  assert.ok(!('tools' in first.body));
  assert.doesNotMatch(JSON.stringify(first.body), /fixture|wx_private|senderId|AGY_/);
  assert.equal(sent.auth, 'Bearer fixture');
  assert.equal(sent.body.text, '收到');
  assert.deepEqual(next.body.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(next.body.messages.at(-1).content, /第二条.*\n引用：引用测试/);
});

test('HTTP backend rejects redirection, error bodies, invalid completions and oversized output without retry', async t => {
  const service = await server(t, ({ body }, res) => {
    if (body.model === 'redirect') return res.writeHead(307, { location: '/unexpected' }).end();
    if (body.model === 'error') return res.writeHead(429).end('private detail');
    if (body.model === 'large') return res.end('x'.repeat(2097153));
    if (body.model === 'tool') return res.end('{"choices":[{"message":{"content":"foo","tool_calls":[]}}]}');
    res.end('private detail');
  });
  const run = createBackend(configFor({ BACKEND: 'openai', OPENAI_MODEL: 'test', OPENAI_BASE_URL: service.url }));
  for (const model of ['redirect', 'error', 'invalid', 'tool', 'large']) {
    await assert.rejects(run({ messages: [inbound], model }), err => !err.message.includes('private detail'));
  }
  assert.equal(service.requests.length, 5);
  assert.ok(service.requests.every(req => !req.auth && req.path === '/chat/completions'));
});

test('HTTP backend respects timeout and caller cancellation', async t => {
  const service = await server(t, () => {});
  const run = createBackend(configFor({ BACKEND: 'openai', OPENAI_MODEL: 'test',
    OPENAI_BASE_URL: service.url, MODEL_TIMEOUT_MS: '50' }));
  await assert.rejects(run({ messages: [inbound], signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(run({ messages: [inbound] }), { name: 'TimeoutError' });
});

test('AGY pool adapter preserves resume and usage with admin privilege independently disabled', async () => {
  const config = configFor({ BACKEND: 'agy', AGY_SSH_HOST: 'offline.invalid', AGY_SSH_USER: 'fixture',
    AGY_REMOTE_CWD: '/fixture', AGY_MODEL: 'configured' });
  const calls = [];
  const run = createBackend(config, { pool: { async sendTurn(turn) {
    calls.push(turn);
    return { response: 'ok', conversationId: 'next', inputTokens: 3, totalTokens: 7 };
  } } });
  const result = await run({ sessionKey: 'wx_private:test', sessionId: 'prior', allowAdminOps: true });
  assert.equal(calls[0].model, 'configured');
  assert.equal(calls[0].allowAdminOps, false);
  assert.equal(calls[0].conversationId, 'prior');
  assert.equal(result.sessionId, 'next');
  assert.equal(result.usage.totalTokens, 7);
  await run({ isFreshWindow: true, sessionId: 'prior' });
  assert.equal(calls[1].conversationId, undefined);
});

test('transfer claims require opt-in, exact sender and receiver, and are deduplicated at HTTP boundary', async t => {
  const driver = await server(t, (_, res) => res.end('{"ok":true,"alreadyClaimed":true}'));
  const transfer = { ...inbound, wcpay: { kind: 'transfer', transferId: 'tx', isClaimable: true,
    isForSelf: true, paySubtype: '1', receiverUsername: 'bot', payerUsername: 'peer' } };
  const options = { WECHAT_ALLOWED_PRIVATE: 'peer', WECHAT_DRIVER_URL: driver.url,
    WECHAT_ENABLE_SEND: '1', WECHAT_ENABLE_TRANSFER: '1', WECHAT_TRANSFER_SENDERS: 'peer' };
  for (const overrides of [{ WECHAT_ENABLE_TRANSFER: '0' }, { WECHAT_ENABLE_SEND: '0' },
    { WECHAT_TRANSFER_SENDERS: '*' }, { WECHAT_TRANSFER_SENDERS: 'other' }]) {
    const { post, bridge } = await start(t, { ...options, ...overrides });
    await post(transfer);
    await bridge.shutdown();
  }
  const { post, bridge } = await start(t, options);
  await post({ ...transfer, wcpay: { ...transfer.wcpay, receiverUsername: 'other' } });
  await post({ ...transfer, wcpay: { ...transfer.wcpay, payerUsername: 'other' } });
  assert.equal(driver.requests.length, 0);
  await post(transfer);
  await post({ ...transfer, messageId: 'm2' });
  await bridge.shutdown();
  assert.deepEqual(driver.requests.map(item => item.path), ['/claim_transfer']);
  assert.equal(driver.requests[0].body.transferId, 'tx');
});

test('local reports use only the current chat and exact quote, no model or media path',async t=>{
  const driver = await server(t,(_,res)=>res.end('{"ok":true}'));
  const room='test@chatroom';
  const {post,bridge}=await start(t,{WECHAT_ALLOWED_GROUPS:room,WECHAT_ENABLE_SEND:'1',
    WECHAT_DRIVER_URL:driver.url, BACKEND:'openai',OPENAI_BASE_URL:driver.url,OPENAI_MODEL:'offline'});
  const send = (id,text,extra={})=>post({...inbound,isGroup:true,chatId:room,isAtSelf:true,
    messageId:'r'+id,serverId:String(id),text,...extra});
  await send(11,'[合并转发: private]\nname: [图片]\nname: /reset',{isAtSelf:false});
  await send(12,'/统计',{isAtSelf:false});
  await send(13,'/统计');
  await send(14,'@bot /我的统计 今天');
  await send(15,'/转发概览',{quotedServerId:'11'});
  await send(16,'/引用信息',{quotedServerId:'11'});
  await send(17,'/引用信息',{quotedServerId:'91',quotedText:'private'});
  await send(17,'/引用信息',{quotedServerId:'91'});
  await t.waitFor(()=>assert.equal(driver.requests.length,5));
  await send(18,'',{eventType:'revoke',revokedServerId:'11',localType:10000});
  await send(19,'/我的统计');
  await bridge.shutdown();
  assert.ok(driver.requests.every(r=>r.path==='/send' && r.body.chatId===room));
  const texts=driver.requests.map(r=>r.body.text);
  assert.match(texts[0],/仅限桥接管理员/);
  assert.match(texts[1],/可统计 1 条/);
  assert.match(texts[2],/显示 2 行。图片标记 1/);
  assert.match(texts[3],/本会话引用已匹配/);
  assert.match(texts[4],/请引用/);
  assert.match(texts[5],/可统计 0 条/);
  assert.doesNotMatch(texts.join(''),/private|name|peer|reset/);
});

test('opt-in group model budget is per room and does not consume private turns', async t=>{
  const driver = await server(t,(_,res)=>res.end('{"ok":true}'));
  const {post,bridge}=await start(t,{WECHAT_ALLOWED_GROUPS:'a@chatroom,b@chatroom',
    WECHAT_ALLOWED_PRIVATE:'peer',WECHAT_ENABLE_SEND:'1',WECHAT_DRIVER_URL:driver.url,
    GROUP_REPLY_LIMIT_ENABLED:'1',GROUP_REPLY_COOLDOWN_SEC:'0',GROUP_MAX_REPLIES_PER_HOUR:'1'});
  for (const [n,room] of ['a','a','b'].entries())
    await post({...inbound,isGroup:true,chatId:room+'@chatroom',isAtSelf:true,messageId:'g'+n,text:'提问'+n});
  await post(inbound);
  await bridge.shutdown();
  assert.deepEqual(driver.requests.map(r=>r.body.chatId).sort(),['a@chatroom','b@chatroom','peer']);
});

test('private access checks and group policy are local, read-only and scoped to the administrator', async t=>{
  const driver=await server(t,(_,res)=>res.end('{"ok":true}'));
  const room='one@chatroom';
  const {post,bridge}=await start(t,{WECHAT_ALLOWED_PRIVATE:'peer,hidden',WECHAT_ADMIN_WXIDS:'peer',
    WECHAT_ALLOWED_GROUPS:room,WECHAT_ENABLE_SEND:'1',WECHAT_DRIVER_URL:driver.url,
    GROUP_REPLY_LIMIT_ENABLED:'1',GROUP_MAX_REPLIES_PER_HOUR:'9'});
  const send=(messageId,text,extra={})=>post({...inbound,messageId,text,...extra});
  const group={chatId:room,isGroup:true,isAtSelf:true};
  await send('a','/private list');
  await send('b','/private check hidden');
  await send('c','/private add outsider');
  await send('d','/private check outsider');
  await send('e','/private list',group);
  await send('f','/群策略',group);
  await send('g','/群策略',{...group,senderId:'hidden',isOwner:true});
  await send('h','/本地帮助',{...group,senderId:'hidden'});
  await send('i','/本地帮助',{...group,isAtSelf:false});
  await bridge.shutdown();
  assert.equal(driver.requests.length,8);
  const replies=id=>driver.requests.filter(r=>r.body.chatId===id).map(r=>r.body.text);
  const expected=[/2 个精确/,/允许处理/,/只读/,/未放行/,/仅限桥接管理员/,/每小时 9 轮/,/请由桥接管理员/,/我的统计/];
  [...replies('peer'),...replies(room)].forEach((s,i)=>assert.match(s,expected[i]));
  for (const r of driver.requests) {
    assert.equal(r.path,'/send');
    assert.doesNotMatch(r.body.text,/hidden|outsider/);
  }
});

test('persisted recalls reject replay before scheduling and quote hydration cannot fix conflicting identity',async t=>{
  const driver=await server(t,(_,res)=>res.end('{"ok":true}'));
  const {post,bridge}=await start(t,{WECHAT_ALLOWED_PRIVATE:'peer',WECHAT_ENABLE_SEND:'1',
    WECHAT_DRIVER_URL:driver.url},dir=>{
    const archive=new MessageArchive({filename:path.join(dir,'message-archive.db')});
    const sessionKey='wx_private:peer';
    archive.record({sessionKey,userId:'peer',messageId:'orig',serverId:'456',timestamp:Date.now(),text:'synthetic'});
    archive.markRecalled(sessionKey,'123');
    archive.close();
  });
  await post({...inbound,serverId:'123',text:'replay'});
  for(const [i,attrs] of [{quotedSenderId:'conflict'},{quotedAttachment:{type:'video',svrId:'991'}},{}].entries())
    await post({...inbound,messageId:'q'+i,text:'/引用信息',quotedServerId:'456',...attrs});
  await bridge.shutdown();
  const texts=driver.requests.map(r=>r.body.text);
  assert.equal(texts.length,3);
  assert.match(texts[0],/请引用/);
  assert.match(texts[1],/请引用/);
  assert.match(texts[2],/已匹配/);
});
