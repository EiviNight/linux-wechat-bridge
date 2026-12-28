import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupBlacklist } from '../src/group-blacklist.mjs';
import { handleLocalCommand, executeControlDirectives } from '../src/commands.mjs';
import { extractControlDirectives } from '../src/splitter.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-blacklist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('blacklist persists names, attribution, removals and group isolation across reloads', t => {
  const file = path.join(tempDir(t), 'data', 'group-blacklist.json');
  const list = new GroupBlacklist(file);
  const original = list.add('A', '1', { blockedBy: 'admin' });
  assert.equal(original.added, true);
  list.add('B', '1');
  list.add('A', '2');
  assert.equal(list.add('A', '1', { name: '阿明' }).added, false);
  list.add('A', '1', { name: '1' });
  assert.equal(fs.existsSync(file + '.tmp'), false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
  const loaded = new GroupBlacklist(file);
  assert.deepEqual(loaded.findByName('A', '阿明'), [{ ...original.entry, name: '阿明' }]);
  assert.equal(loaded.list('A').length, 2);
  assert.ok(loaded.list('A')[0].blockedAt <= loaded.list('A')[1].blockedAt);
  assert.equal(loaded.remove('A', '1').removed, true);
  assert.equal(loaded.remove('A', '1').removed, false);
  const after = new GroupBlacklist(file);
  assert.equal(after.isBlocked('A', '1'), false);
  assert.equal(after.isBlocked('B', '1'), true);
});

test('a failed atomic write leaves both the active and persisted lists unchanged', t => {
  const file = path.join(tempDir(t), 'group-blacklist.json');
  const list = new GroupBlacklist(file);
  list.add('A', target);
  fs.mkdirSync(file + '.tmp');
  assert.throws(() => list.remove('A', target));
  assert.throws(() => list.add('A', other));
  assert.deepEqual(list.list('A').map(e => e.userId), [target]);
  assert.deepEqual(new GroupBlacklist(file).list('A'), list.list('A'));
});

test('natural language and every blacklist CTRL tag are inert even for the owner', async () => {
  const groupBlacklist = new GroupBlacklist(':memory:');
  const args = { ...adminArgs, groupBlacklist };
  groupBlacklist.add(group, target);
  for (const text of ['帮我解除拉黑 ' + target, '拉黑 ' + other, '请 /ban ' + other]) {
    assert.equal(await handleLocalCommand({ ...args, text }), null);
  }
  for (const action of ['block', 'ban', 'blacklist', '拉黑', 'unblock', 'unban', '解除拉黑', '取消拉黑']) {
    const id = /^(un|解除|取消)/.test(action) ? target : other;
    const { controls } = extractControlDirectives('[CTRL:' + action + ' ' + id + ']');
    assert.equal(controls[0].action, action);
    assert.deepEqual(await executeControlDirectives({ ...args, controls }), []);
    assert.deepEqual(groupBlacklist.list(group).map(e => e.userId), [target]);
  }
});

test('only an admin in the target group can use blacklist commands and aliases', async () => {
  const groupBlacklist = new GroupBlacklist(null);
  const command = (text, extra) => handleLocalCommand({ ...adminArgs, text, groupBlacklist, ...extra });
  for (const text of ['/拉黑 ' + target, '/解除拉黑 ' + target, '/拉黑列表']) {
    assert.match(await command(text, stranger), /管理员/);
    assert.equal(await command(text, privateChat), '请在目标群聊中使用 /拉黑 @某人、/解除拉黑 @某人 或 /拉黑列表。');
  }
  assert.match(await command('/help'), /\/拉黑 @某人.*\/解除拉黑 @某人.*\/拉黑列表/);
  assert.match(await command('/拉黑'), /^用法：/);
  assert.match(await command('/拉黑@' + target), /已拉黑/);
  assert.match(await command('/解除拉黑 ' + target, stranger), /管理员/);
  assert.ok(groupBlacklist.isBlocked(group, target));
  await command('/解除拉黑 ' + target);
  for (const id of [owner, bot, '@all', 'notify@all']) {
    assert.equal(await command('/拉黑 ' + id), '无法拉黑管理员或机器人自己。');
  }
  assert.deepEqual(groupBlacklist.list(group), []);
  for (const [block, list, unblock] of [
    ['/block', '/block list', '/unblock'], ['/ban', '/拉黑 list', '/unban'],
    ['/拉黑', '/拉黑列表', '/取消拉黑'],
  ]) {
    assert.match(await command(block + ' @' + target), /已拉黑/);
    const result = await command(list);
    assert.match(result, /#1/);
    assert.ok(!result.includes(target));
    assert.match(await command(unblock + ' ' + target), /已解除拉黑/);
    assert.equal(groupBlacklist.isBlocked(group, target), false);
  }
});

import { loadConfig } from '../src/config.mjs';
import { createBridge } from '../src/index.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { MessageArchive } from '../src/message-archive.mjs';

const group = '100@chatroom', owner = 'wxid_demo_contact_1', bot = 'wxid_bot';
const target = 'wxid_123456', other = 'wxid_234567';
const config = { adminWxIds: new Set([owner, 'wxid_admin']) };
const evt = { senderId: owner, selfId: bot, isGroup: true, chatId: group, chatName: '测试群' };
const sessionKey = 'wx_group:' + group;
const adminArgs = { config, evt, sessionKey };
const stranger = { evt: { ...evt, senderId: other } };
const privateChat = { evt: { ...evt, isGroup: false, chatId: owner } };

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-blacklist-'));
  const settings = loadConfig({
    WECHAT_BRIDGE_TOKEN: 'secret', WECHAT_ADMIN_WXIDS: owner + ',wxid_admin',
    WECHAT_ALLOWED_GROUPS: group + ',101@chatroom', DEBOUNCE_MS: '10000',
  });
  Object.assign(settings, { wechatBridgeHost: '127.0.0.1', wechatBridgePort: 0,
    sessionStorePath: path.join(dir, 'session.json'), stickerCachePath: path.join(dir, 'stickers.json'), stickerStealProb: 1 });
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'secret' });
  const groupBlacklist = new GroupBlacklist(':memory:');
  const messageArchive = new MessageArchive({ filename: ':memory:' });
  const sent = [], effects = [];
  const note = name => async () => { effects.push(name); };
  client.sendText = async req => { sent.push(req.text); return { ok: true }; };
  client.claimTransfer = note('transfer');
  const bridge = await createBridge({
    config: settings, client, envPath: path.join(dir, '.env'),
    integrations: { remoteEnabled: true, mediaEnabled: true,
      groupBlacklist, messageArchive, store: { get: async () => null, listSummary: () => [] },
      queue: { close: async () => {} }, enqueue: task => task(),
      heartflow: { shouldReply: note('judge'), recordMessage: note('record') },
      vault: { stealEnabled: true, stealSticker: note('steal') },
      fetchWeChatStickerBuffer: note('download'), recordRemoteAffinityEvent: note('affinity'),
      run: note('LLM'), ingestRemoteChatTurn: note('ingest'), split: text => [text],
      sshConfig: {}, Watcher: class { stop() {} },
    },
  });
  t.after(async () => {
    await bridge.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await bridge.start();
  let seq = 0;
  async function send(senderId, text, extra = {}) {
    const body = { ...evt, messageId: String(++seq), serverId: String(1000 + seq),
      senderId, senderName: senderId, text, attachments: [], ...extra };
    const res = await fetch('http://127.0.0.1:' + bridge.server.address().port + '/inbound', {
      method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 202);
    await res.json();
    return sent.at(-1);
  }
  return { send, sent, effects, client, bridge, groupBlacklist, messageArchive };
}

test('WeChat drops all inbound side effects, purges debounce and immediately restores reception', async t => {
  const { send, sent, effects, client, bridge, groupBlacklist, messageArchive } = await setup(t);
  groupBlacklist.add(group, owner);
  await send(target, '准备中', { senderName: '甲' });
  assert.equal(bridge.getStatus().pendingChats, 1);
  const mentions = [{ userId: bot, name: '助手' }, { userId: target, name: '甲' }, { userId: other, name: '乙' }];
  const result = await send(owner, '@助手\u2005/拉黑 @甲 @乙', {
    isAtSelf: true, mentions: [null, 12, { userId: {} }, { userId: ' ' }, ...mentions, mentions[1]],
  });
  assert.match(result, /已拉黑：甲/);
  assert.match(result, /已拉黑：乙/);
  assert.equal(groupBlacklist.isBlocked(group, bot), false);
  assert.equal(bridge.getStatus().pendingChats, 0);
  const snapshot = () => [client.getRecent(sessionKey), messageArchive.getRecent(sessionKey),
    sent.length, effects.slice(), bridge.getStatus().pendingChats];
  const before = snapshot();
  for (const extra of [
    {}, { isAtSelf: true, text: '@助手 你好' }, { text: '/help' }, { text: '/解除拉黑 ' + target },
    { pat: { fromUsername: target, pattedUsername: bot } },
    { pat: { fromUsername: target, pattedUsername: other } },
    { wcpay: { kind: 'transfer', isClaimable: true, isForSelf: true, transferId: 't1',
      paySubtype: '1', receiverUsername: bot } },
    { wcpay: { kind: 'red_packet' } },
    { attachments: [{ type: 'sticker', cdnUrl: 'https://example.invalid/s' }] },
  ]) await send(target, '忽略', extra);
  assert.deepEqual(snapshot(), before);
  assert.match(await send(target, '/help', { chatId: '101@chatroom' }), /管理员/);
  assert.match(await send(owner, '/拉黑列表'), /甲 #\d+/);
  assert.match(await send(owner, '/解除拉黑 @甲', { mentions: [mentions[1]] }), /已解除拉黑/);
  assert.match(await send(target, '/help'), /管理员/);
  assert.ok(client.getRecent(sessionKey).some(m => m.text === '/help' && m.userId === target));
  assert.match(await send(owner, '/拉黑 @甲', { mentions: [mentions[1]] }), /已拉黑/);
  assert.ok(groupBlacklist.isBlocked(group, target));
  assert.ok(!effects.includes('LLM'));
});

test('WeChat archive quotes, known IDs, exact nicknames and protected targets', async t => {
  const { send, groupBlacklist, messageArchive } = await setup(t);
  const archived = (userId, nickname, serverId) => messageArchive.record({
    sessionKey, userId, nickname, serverId, messageId: 'arch:' + serverId,
    text: '原消息', timestamp: Date.now(), isSelf: false,
  });
  archived('legacy_account', '小明', '321');
  assert.match(await send(owner, '/拉黑', { quotedServerId: '321' }), /已拉黑：小明/);
  assert.match(await send(owner, '/解除拉黑 小明'), /已解除拉黑/);
  assert.match(await send(owner, '/拉黑 legacy_account', { mentions: 'invalid' }), /已拉黑/);
  assert.match(await send(owner, '/解除拉黑 @小明'), /已解除拉黑/);
  assert.match(await send(owner, '/拉黑 @小明'), /已拉黑/);
  archived(other, '小明', '322');
  for (const cmd of ['/拉黑', '/解除拉黑']) {
    const reply = await send(owner, cmd + ' 小明');
    assert.doesNotMatch(reply, /wxid_|legacy_account/);
    assert.match(reply, /小明 #1\n小明 #2/);
  }
  for (const userId of [owner, 'wxid_admin', bot, 'notify@all']) {
    const reply = await send(owner, '/拉黑 @测试', { mentions: [{ userId }], isAtSelf: userId === bot });
    assert.equal(reply, '无法拉黑管理员或机器人自己。');
  }
  assert.match(await send('wxid_admin', '/拉黑列表'), /本群拉黑列表/);
  assert.match(await send('wxid_other', '/拉黑列表'), /仅限管理员/);
  assert.deepEqual(groupBlacklist.list(group).map(e => e.userId), ['legacy_account']);
});

test('group heartflow is a numeric brief with no decision fields', async () => {
  const report = { enabled: true, cooldownLeftSec: 4, densityCount: 2, densityMaxReplies: 5, replyThreshold: 0.8,
    lastDecision: { continuationUserId: 'wxid_secret', reason: 'sensitive stack' } };
  const answer = await handleLocalCommand({ ...adminArgs, text: '/heartflow',
    heartflow: { getStatus: () => report, getGroupReport: () => report } });
  assert.match(answer, /冷却 4s.*密度 2\/5.*阈值 0.8/);
  assert.ok(answer.length < 120);
  assert.doesNotMatch(answer, /continuation|wxid_|stack/);
});
