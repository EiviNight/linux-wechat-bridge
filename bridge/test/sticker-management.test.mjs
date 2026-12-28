import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { StickerVault } from '../src/sticker-vault.mjs';
import { MessageArchive } from '../src/message-archive.mjs';
import * as commands from '../src/commands.mjs';
import { extractControlDirectives, formatControlNotes } from '../src/splitter.mjs';
import { stickerTarget } from '../src/sticker-controls.mjs';

const jpeg = n => Buffer.concat([Buffer.from([255, 216, 255]), Buffer.alloc(128, n)]);
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const bytes = jpeg(1);
const sha = hash(bytes);

async function fixture(t, max = 10) {
  const vaultDir = await mkdtemp(path.join(tmpdir(), 'sticker-management-'));
  t.after(() => rm(vaultDir, { recursive: true, force: true }));
  const open = () => {
    const vault = new StickerVault({ vaultDir, config: { stickerMaxStolen: max, stickerStealProb: 1 } });
    vault._embedItems = async () => {};
    vault._inspectSticker = async () => ({ safe: true, desc: '香蕉猫' });
    return vault;
  };
  return { open, vault: open(), vaultDir };
}

test('admin delete persists, blocks before vision, and only successful forced restore unblocks', async t => {
  const { vault, open } = await fixture(t);
  const peer = open();
  const item = (await vault.stealSticker({ buffer: bytes })).item;
  assert.equal(item.sha256, sha);
  const deleted = vault.deleteItem(sha.slice(0, 12));
  assert.deepEqual(deleted, { ok: true, removed: 1, blocked: true, item: { id: sha, desc: '香蕉猫', packId: '', sha256: sha } });
  assert.deepEqual(JSON.parse(await readFile(vault.dbPath)).blockedHashes, [sha]);
  assert.equal(peer.getStats().blockedCount, 1);
  assert.equal(open().blockedHashes.has(sha), true);
  let calls = 0;
  peer._inspectSticker = async () => { calls++; return { safe: false }; };
  assert.deepEqual(await peer.stealSticker({ buffer: bytes }), {
    ok: false, status: 'blocked', reason: 'blocked', detail: 'Sticker was deleted by admin',
  });
  assert.equal(calls, 0);
  assert.equal((await peer.stealSticker({ buffer: bytes, force: true })).ok, false);
  assert.equal(open().getStats().blockedCount, 1);
  assert.equal((await vault.stealSticker({ buffer: bytes, force: true, pinned: true })).status, 'added');
  assert.equal(peer.getStats().blockedCount, 0);
  assert.equal(open().items[0].pinned, true);
});

test('eviction and explicit unblocked delete allow re-steal', async t => {
  const { vault, open } = await fixture(t, 1);
  for (const [i, n] of [1, 2, 1].entries()) {
    assert.equal((await vault.stealSticker({ buffer: jpeg(n), sessionKey: String(i) })).status, 'added');
    assert.equal(vault.items.length, 1);
    assert.equal(vault.getStats().blockedCount, 0);
  }
  assert.equal(vault.deleteItem(sha, { blockReSteal: false }).blocked, false);
  assert.equal(open().getStats().blockedCount, 0);
});

test('hash deletes all copies, keeps referenced files, validates inputs and blocks absent images', async t => {
  const { vault, open, vaultDir } = await fixture(t);
  const { item } = await vault.stealSticker({ buffer: bytes });
  const local = path.join(vaultDir, item.filePath);
  await writeFile(path.join(vaultDir, 'files/copy.jpg'), bytes);
  vault.items.push({ ...item, id: 'copy', filePath: 'files/copy.jpg' },
    { ...item, id: 'other', sha256: hash(jpeg(3)) });
  vault._save();
  assert.equal(vault.deleteByHash(sha.toUpperCase()).removed, 2);
  assert.ok(existsSync(local));
  assert.ok(!existsSync(path.join(vaultDir, 'files/copy.jpg')));
  assert.equal(vault.deleteByHash('bad').ok, false);
  const absent = hash(jpeg(4));
  assert.equal(vault.deleteByHash(absent, { blockIfMissing: false }).ok, false);
  assert.equal(vault.deleteByHash(absent, { blockReSteal: false }).ok, false);
  assert.deepEqual(vault.deleteByHash(absent), { ok: true, removed: 0, blocked: true, alreadyAbsent: true, sha256: absent });
  assert.equal(open().getStats().blockedCount, 2);
});

test('a concurrent deletion during vision wins over automatic ingestion', async t => {
  const { vault, open } = await fixture(t);
  vault._inspectSticker = async () => { open().deleteByHash(sha); return { safe: true, desc: '猫' }; };
  assert.equal((await vault.stealSticker({ buffer: bytes })).status, 'blocked');
  assert.equal(open().items.length, 0);
});

test('legacy vault loads and ranks exact, phrase, and token matches across fields', async t => {
  const { vault } = await fixture(t);
  await writeFile(vault.dbPath, JSON.stringify({ packs: [], items: [
    { id: 'one', tags: ['Happy'], category: 'Cat' },
    { id: 'two', packId: 'happy cat memes' },
    { id: 'three', desc: 'Happy Cat', pinned: true },
  ] }));
  assert.deepEqual(vault.searchItems('HAPPY cat').map(m => m.id), ['three', 'two', 'one']);
  assert.equal(vault.searchItems('cat', { limit: 1 }).length, 1);
  assert.equal(vault.searchItems('THREE')[0].pinned, true);
  assert.equal(vault.getStats().blockedCount, 0);
});

const { adminTurn, executeControlDirectives, mixedGroupControls } = commands;
const wx = 'trustedOwner' in commands;
const owner = wx ? 'wxid_demo_contact_1' : '8000000700';
const config = wx ? { adminWxIds: new Set([owner]) } : { adminIds: new Set([owner]) };
const key = wx ? 'wx_group:chat' : 'group:123';
const message = (extra = {}) => ({
  isGroup: true, isAtSelf: true, messageId: 'cmd', timestamp: Date.now(), text: '@助手 删了这个表情',
  ...(wx ? { chatId: 'chat', senderId: owner } : { groupId: '123', userId: owner, sessionKey: key }),
  ...extra,
});
const stranger = () => message(wx ? { senderId: 'other' } : { userId: 'other' });
const wrap = evt => wx ? evt : { msg: evt };
const att = { type: 'image', data: { file: 'sample' } };
const parse = text => extractControlDirectives(text).controls;
const ref = id => wx ? { quotedServerId: id } : { replyId: id };

async function run(text, stickerVault, evt = message(), context = {}, quoted = null) {
  const controls = typeof text === 'string' ? parse(text) : text;
  const stickerContext = { ...context };
  if (wx) stickerContext.fetchImage ??= async () => ({ buffer: bytes });
  const notes = await executeControlDirectives({
    controls, config, stickerVault, quoted, msg: evt, evt, sessionKey: key, stickerContext,
    onebot: { callAction: async () => ({ base64: bytes.toString('base64') }) },
    saveSticker: async options => {
      const image = await stickerTarget({ evt: options.evt, key, ...stickerContext }).image();
      return image?.buffer && stickerVault.stealSticker({ ...options, ...image });
    },
  });
  return { notes, ...formatControlNotes(controls, notes, true) };
}

test('all save aliases preserve multi-word tags and pin current, quoted and recent images', async () => {
  const saved = [];
  const vault = { stealSticker: options => { saved.push(options); return { ok: true }; } };
  const aliases = ['sticker add', 'sticker save', 'sticker 添加', 'sticker 收藏', 'savesticker', '存表情', 'sticker_add'];
  for (const action of aliases) {
    await run(`[CTRL:${action} 开心 猫 猫]`, vault, message({ attachments: [att] }));
  }
  await run([{ action: 'sticker', args: ['add', '开心 猫 猫'] }], vault, message({ quotedAttachment: att }));
  await run('[CTRL:savesticker 开心 猫 猫]', vault, message(), { getRecent: () => [message({ messageId: 'pic', attachments: [att], timestamp: Date.now() - 500 })] });
  assert.equal(saved.length, aliases.length + 2);
  for (const options of saved) {
    assert.equal(options.userTags, '开心 猫 猫');
    assert.equal(options.pinned && options.force, true);
    assert.deepEqual(options.buffer, bytes);
  }
});

test('quoted archive ID outranks last, then empty RAM recovers latest bot sticker after restart', async t => {
  let messageArchive;
  t.after(() => messageArchive?.close());
  const { vaultDir } = await fixture(t);
  const filename = path.join(vaultDir, 'archive.db');
  const db = new MessageArchive({ filename });
  const base = { sessionKey: key, userId: 'bot', isSelf: true, timestamp: Date.now() - 2000 };
  const localPath = path.join(vaultDir, 'saved.jpg');
  await writeFile(localPath, bytes);
  db.record({ ...base, messageId: 'old', serverId: '818', text: '[表情包]' }, {
    sentImages: [{ kind: 'sticker', vaultId: sha, localPath, sha256: sha, size: bytes.length }],
  });
  db.record({ ...base, messageId: 'new', timestamp: Date.now() - 1000, text: '[表情包 id=latest123456 描述:猪猪侠]' });
  db.record({ ...base, messageId: 'spoof', userId: 'someone', isSelf: false, timestamp: Date.now(), text: '[表情包 id=spoof]' });
  db.close();
  messageArchive = new MessageArchive({ filename });
  const lastSentStickers = new Map([[key, 'latest123456']]);
  const context = { messageArchive, lastSentStickers };
  const deleted = [];
  const vault = { deleteItem: (id, opts) => {
    assert.equal(opts.blockReSteal, true);
    deleted.push(id);
    return { ok: true, blocked: true, item: { id } };
  } };
  const quoted = message(ref(wx ? '818' : 'old'));
  await run('[CTRL:sticker del last]', vault, quoted, context);
  assert.equal(lastSentStickers.get(key), 'latest123456');
  const saved = [];
  await run('[CTRL:sticker add]', { stealSticker: opt => { saved.push(opt); return { ok: true }; } }, quoted, context);
  assert.deepEqual(saved[0].buffer, bytes);
  await run('[CTRL:sticker_del]', vault, quoted, context);
  lastSentStickers.clear();
  await run('[CTRL:sticker del last]', vault, message(), context);
  lastSentStickers.set(key, sha);
  await run('[CTRL:delete_sticker]', vault, message(), context);
  assert.equal(lastSentStickers.has(key), false);
  assert.deepEqual(deleted, [sha, sha, 'latest123456', sha]);
});

test('live quoted text and sentImages identify a non-latest bot sticker', async () => {
  const ids = [];
  const vault = { deleteItem: id => { ids.push(id); return { ok: true }; } };
  await run('[CTRL:sticker del quoted]', vault, message({ quotedText: '[表情包 id=abc_987 描述:猫]' }));
  await run('[CTRL:delete_sticker]', vault, message(ref('9')), {
    messageArchive: { getByServerId: () => ({ isSelf: true, sentImages: [{ vaultId: 'xyz' }] }) },
  });
  assert.deepEqual(ids, ['abc_987', 'xyz']);
});

test('quoted, attached and immediately preceding images use the downloaded SHA-256', async () => {
  const calls = [];
  const vault = { deleteByHash: (id, opts) => {
    calls.push([id, opts]);
    return { ok: true, removed: 0, blocked: true, alreadyAbsent: true, sha256: id };
  } };
  const context = { lastSentStickers: new Map([[key, 'unrelated']]) };
  await run('[CTRL:sticker del quoted]', vault, message({ quotedAttachment: att }), context);
  await run('[CTRL:sticker del 这张图]', vault, message({ attachments: [att] }), context);
  await run('[CTRL:sticker del 这个]', vault, message(), {
    ...context, getRecent: () => [message({ messageId: 'before', timestamp: Date.now() - 5000, attachments: [att] })],
  });
  assert.deepEqual(calls, Array(3).fill([sha, { blockIfMissing: true, blockReSteal: true }]));
  assert.equal(context.lastSentStickers.get(key), 'unrelated');
  const fail = await run('[CTRL:sticker del quoted]', vault, message(ref('missing')), context);
  assert.equal(fail.failed, true);
  const expired = await run('[CTRL:sticker del 当前]', vault, message(), {
    getRecent: () => [message({ messageId: 'old', timestamp: Date.now() - 61000, attachments: [att] })],
  });
  assert.equal(expired.failed, true);
});

test('keyword deletes only unique or clear exact hits and ambiguous choices override optimistic replies', async t => {
  const { vault } = await fixture(t);
  vault.items = ['香蕉猫', '香蕉猫 摸头', '猪猪侠 摸头', '猪猪侠 开心'].map((desc, i) =>
    ({ id: hash(jpeg(i)), desc, filePath: `files/${i}.jpg`, sha256: hash(jpeg(i)) }));
  vault._save();
  const first = await run('[CTRL:sticker del 香蕉猫]', vault);
  assert.match(first.text, /香蕉猫.*不会再自动/);
  assert.equal(vault.items.length, 3);
  const choices = await run('好哒删掉啦 [CTRL:sticker del 猪猪侠]', vault);
  assert.equal(choices.failed, true);
  assert.match(choices.text, /找到多张匹配.*\n1\. [0-9a-f]{12}: 猪猪侠 摸头\n2\. [0-9a-f]{12}: 猪猪侠 开心/u);
  assert.equal(vault.items.length, 3);
  assert.equal((await run('[CTRL:sticker del 猪猪侠 开心]', vault)).failed, false);
  assert.equal(vault.items.length, 2);
  assert.equal((await run('[CTRL:sticker del 恐龙]', vault)).failed, true);
});

test('mixed direct owner control uses only owner media and leaves admin mode disabled', async () => {
  const other = stranger();
  other.attachments = [att];
  const request = message({ quotedAttachment: att });
  const batch = [wrap(request), wrap(other)];
  assert.equal(adminTurn(config, batch, true), false);
  const scope = mixedGroupControls(config, batch, true);
  assert.equal(scope.owner, request);
  const controls = parse('[CTRL:group_add 77777][CTRL:model test][CTRL:reset][CTRL:sticker del quoted][CTRL:memory_add evil][CTRL:private_del 12345][CTRL:heartflow_on][CTRL:sticker add][CTRL:sticker install pack]');
  const allowed = controls.filter(scope.allows);
  assert.deepEqual(allowed, [{ action: 'sticker', args: ['del', 'quoted'] }]);
  const deleted = [];
  const vault = { deleteByHash: id => { deleted.push(id); return { ok: true, sha256: id }; } };
  await run(allowed, vault, scope.owner, { mixed: true });
  assert.deepEqual(deleted, [sha]);
  assert.equal(mixedGroupControls(config, batch, false), null);
  assert.equal(mixedGroupControls(config, batch, true, true), null);
  assert.equal(mixedGroupControls(config, [wrap(other)], true), null);
  assert.equal(mixedGroupControls(config, [wrap(message({ isAtSelf: false })), wrap(other)], true), null);
  const unrelated = mixedGroupControls(config, [wrap(other), wrap(message({ text: '你好' }))], true);
  assert.equal(controls.filter(unrelated.allows).length, 0);
  const memory = mixedGroupControls(config, [wrap(other), wrap(message({ text: '删除这条记忆' }))], true);
  assert.equal(controls.filter(memory.allows).length, 0);
  assert.equal(scope.allows({ action: 'sticker', args: ['del', 'other-id'] }), false);
  const foreign = await run(allowed, vault, message({ quotedAttachment: att, quotedSenderId: 'other' }), { mixed: true });
  assert.equal(foreign.failed, true);
  const add = mixedGroupControls(config, [wrap(other), wrap(message({ text: '收藏这个表情' }))], true);
  assert.equal(controls.filter(add.allows).length, 1);
  const denied = await run(controls.filter(add.allows), vault, add.owner, { mixed: true, getRecent: () => [other] });
  assert.equal(denied.failed, true);
  assert.deepEqual((await run('[CTRL:sticker del quoted][CTRL:savesticker]', vault, other)).notes, []);
  assert.equal(deleted.length, 1);
});

test('failed sticker notes always replace optimistic body text', () => {
  for (const note of ['删除失败', '未找到', '没有最近发过的表情', '表情收藏失败', '用法：/表情 del', '找到多张匹配', '收藏未完成', '未收藏']) {
    const result = formatControlNotes(parse('[CTRL:sticker del 这个]'), [note], true);
    assert.equal(result.failed, true, note);
    assert.ok(result.text);
  }
});

test('ID prefix deletion clears only matching session and missing media never deletes a different sticker', async t => {
  const { vault } = await fixture(t);
  await vault.stealSticker({ buffer: bytes, force: true });
  const lastSentStickers = new Map([[key, sha], ['another', sha]]);
  const missing = await run('[CTRL:sticker del quoted]', vault, message({ quotedAttachment: { type: 'image' } }),
    { lastSentStickers, fetchImage: async () => null });
  assert.equal(missing.failed, true);
  assert.equal(lastSentStickers.get(key), sha);
  const result = await run(`[CTRL:sticker del ${sha.slice(0, 12)}]`, vault, message(), { lastSentStickers });
  assert.equal(result.failed, false);
  assert.match(result.text, /不会再自动/);
  assert.equal(lastSentStickers.has(key), false);
  assert.equal(lastSentStickers.get('another'), sha);
  assert.equal(vault.getStats().blockedCount, 1);
});

test('archive attachment lookup uses current session and fails closed when stored bytes changed', async t => {
  const { vaultDir, vault } = await fixture(t);
  const localPath = path.join(vaultDir, 'tampered.jpg');
  await writeFile(localPath, jpeg(2));
  const messageArchive = {
    getByServerId(session, id) {
      if (session !== key || id !== '9000') return null;
      return { isSelf: true, attachments: [{ type: 'image', archiveLocal: true, localPath, sha256: sha }] };
    },
  };
  assert.equal((await run('[CTRL:sticker del quoted]', vault, message(ref('9000')), { messageArchive })).failed, true);
  assert.equal(vault.getStats().blockedCount, 0);
  await writeFile(localPath, bytes);
  assert.equal((await run('[CTRL:sticker del quoted]', vault, message(ref('9000')), { messageArchive })).failed, false);
  assert.ok(vault.blockedHashes.has(sha));
});
