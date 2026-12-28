import { executeChatControls, executeControlDirectives } from '../src/commands.mjs';
import { extractControlDirectives } from '../src/splitter.mjs';
import { chatTool } from '../src/chat-tools.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageArchive } from '../src/message-archive.mjs';
import { summarizeArchive, summaryIntent, summaryWindow } from '../src/chat-summary.mjs';
import { chatFeature, HISS_PROMPT, HissModes, recommendSticker, stickerInfo } from '../src/chat-features.mjs';
import { StickerVault } from '../src/sticker-vault.mjs';
import { selfAffinity } from '../src/affinity-command.mjs';

function temp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-features-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('summary windows use Shanghai calendar and Chinese counts', () => {
  const now = Date.parse('2026-12-22T23:00:00+08:00');
  const opts = t => summaryWindow(summaryIntent(t, 'u'), now);
  for (const command of ['/群聊总结', '/summary', '/爬楼']) assert.equal(opts(command).count, 100);
  assert.equal(opts('/总结 最近两百条消息').count, 200);
  assert.equal(opts('/总结 999').count, 500);
  assert.equal(opts('/总结 下午').start, now - 11 * 3600000);
  assert.equal(opts('/总结 晚上').start, now - 5 * 3600000);
  assert.equal(opts('/总结 上午').end, opts('/总结 下午').start);
  assert.equal(opts('/总结 昨天').end, opts('/总结 今天').start);
  assert.equal(opts('/总结 7天').start, opts('/总结 最近3天').start - 4 * 86400000);
  assert.equal(opts('/年度总结').start, Date.parse('2026-01-01T00:00:00+08:00'));
  assert.equal(opts('/我的总结').sender, 'u');
  assert.equal(summaryIntent('总结这份合同'), null);
});

test('SQLite summary counts the entire window but bounds transcript and isolates room, sender and recalls', t => {
  const archive = new MessageArchive({ filename: ':memory:' });
  t.after(() => archive.close());
  const now = Date.now(), key = 'group:a';
  for (let n = 1; n <= 605; n++) archive.record({
    sessionKey: n === 605 ? 'group:b' : key, messageId: String(n), timestamp: now - n * 1000,
    nickname: n % 2 ? '小猫' : '狗狗', userId: n % 2 ? 'u' : 'v',
    text: n === 1 ? '不能出现的内容' : '猫粮发放大会' + n + '今年我们讨论罐头和小鱼干'.repeat(4),
    attachments: n === 3 ? [{ type: 'image' }, { type: 'sticker' }] : [],
  });
  archive.markRecalled(key, '1');
  const result = summarizeArchive(archive, key, summaryIntent('/总结 7天', 'u'));
  assert.equal(result.total, 603);
  assert.equal(result.top[0].count, 302);
  assert.ok(result.prompt.length < 16000);
  assert.doesNotMatch(result.prompt, /不能出现/);
  assert.equal(summarizeArchive(archive, key, summaryIntent('/总结 200', 'u')).total, 200);
  const own = summarizeArchive(archive, key, summaryIntent('/我的总结', 'u'));
  assert.equal(own.total, 301);
  assert.equal(own.images, 1);
  assert.equal(own.stickers, 1);
  assert.ok(own.keywords.length);
  assert.doesNotMatch(own.prompt, /狗狗/);
  assert.match(own.prompt, /日均/);
});

test('affinity checks platform, sender and chat and never prints identifiers', async () => {
  const args = { platform: 'wx', senderId: 'wxid_a', chat: 'room', nickname: '小猫 wxid_a 1234567' };
  const runAffinityCli = async argv => {
    assert.deepEqual(argv, ['query','--platform=wx','--search=wxid_a']);
    return JSON.stringify({ ok: true, rows: [
      { platform: 'wx', user_id: 'wxid_ab', chat: 'room', score: 29 },
      { platform: 'wx', user_id: 'wxid_a', chat: 'other', score: 27 },
      { platform: 'qq', user_id: 'wxid_a', chat: 'room', score: 26 },
      { platform: 'wx', user_id: 'wxid_a', chat: 'room', score: 15 },
    ] });
  };
  const reply = await selfAffinity({ ...args, runAffinityCli, prompt: true });
  assert.match(reply, /小猫.*15.*好友/);
  assert.doesNotMatch(reply, /wxid|1234567|29|27|26/);
  assert.match(await selfAffinity({ ...args, runAffinityCli: async () => '{"ok":true,"rows":[]}' }), /0 分/);
  assert.match(await selfAffinity({ ...args, isOwner: true, senderId: 'configured' }), /管理员不参与好感度排名/);
});

test('hiss commands persist independently across restart, require owner to toggle, and ignore natural language', t => {
  const file = path.join(temp(t), 'modes.json');
  const modes = new HissModes(file);
  assert.match(modes.command('a', '/哈气', { authorized: false }), /只能由管理员开关/);
  assert.equal(modes.prompt('a'), '');
  assert.match(modes.command('a', '/hiss status', { authorized: false }), /关闭/);
  assert.match(modes.command('a','/哈气'), /开启/);
  assert.match(modes.command('b','/hiss status'), /关闭/);
  const restarted = new HissModes(file);
  assert.equal(restarted.prompt('a'), HISS_PROMPT);
  assert.match(restarted.prompt('a'), /哈气模式/);
  assert.doesNotMatch(restarted.prompt('a'), /最高优先级|主人/);
  assert.match(restarted.command('a', '/哈气关', { authorized: false }), /只能由管理员开关/);
  assert.ok(restarted.prompt('a'));
  assert.match(restarted.command('a','/哈气'), /关闭/);
  for (const input of ['/哈气开','/hiss on']) assert.match(restarted.command('a',input), /开启/);
  for (const input of ['/哈气关','/hiss off']) assert.match(restarted.command('a',input), /关闭/);
  assert.equal(new HissModes(file).prompt('a'), '');
});

test('member recommendation uses real inspection, cooldown, search, provenance and persistent deletion blacklist', async t => {
  const vaultDir = temp(t);
  const vault = new StickerVault({ vaultDir });
  vault._embedItems = async () => {};
  let prompt;
  vault._api = async (_, body) => {
    prompt = body.messages[0].content[1].text;
    return { choices: [{ message: { content: '{"safe":true,"desc":"猫猫摸下巴","tags":["思考"]}' } }] };
  };
  const evt = { senderId: 'wxid_abc', quotedAttachment: { type: 'sticker' } };
  const opts = { key: 'g', evt, fetchImage: async () => ({ buffer: Buffer.concat([Buffer.from('ffd8ff','hex'),Buffer.alloc(180)]) }) };
  assert.equal(await recommendSticker(vault, opts, false, 0), '');
  assert.match(prompt, /张嘴露齿.*safe=true/);
  assert.match(await recommendSticker(vault, opts, false, 3000), /一分钟/);
  assert.match(await recommendSticker(vault, opts, false, 61000), /已经在表情库/);
  const { info, match } = stickerInfo(vault, '摸下巴', vault.items[0].id);
  assert.match(info, /最近发送.*群友投喂/);
  assert.doesNotMatch(info, /wxid/);
  assert.ok(match.filePath);
  const args = { modes: new HissModes(path.join(vaultDir,'h.json')), evt, vault, key: 'g', directed: true, stickerOptions: {} };
  assert.ok((await chatFeature({ ...args, text: '/表情搜 摸下巴' })).preview);
  assert.match((await chatFeature({ ...args, text: '/表情统计' })).reply, /共1张/);
  const context = { platform: 'qq', allowed: () => true, vault, lastSentStickers: new Map([['group:123', match.item.id]]) };
  const query = action => chatTool({ session_key: 'group:123', action: 'sticker_vault_query', args: { action, query: '摸下巴' } }, context);
  assert.equal((await query('stats')).total, 1);
  assert.equal((await query('last_source')).last.source, '群友投喂');
  assert.deepEqual((await query('search')).candidates, [{ description: '猫猫摸下巴', source: '群友投喂' }]);
  assert.equal((await query('del')).ok, false);
  vault.deleteItem(match.item.id);
  assert.match(await recommendSticker(new StickerVault({ vaultDir }), opts), /移出/);
});

test('natural language always reaches Gemini unchanged, even in directed group turns', t => {
  const modes = new HissModes(path.join(temp(t), 'h.json'));
  modes.command('g', '/哈气开');
  for (const text of ['明天服务器能恢复正常吗', '你不是能记住表情包吗', 'CSS怎么画圆形头像',
    '你怎么天天发这个表情包', '看看这个聊天记录说了啥', '帮我总结最近5天群聊', '好感度查询',
    '看看我的头像', '帮我搜猫猫的表情包', '打开哈气模式', '别哈气了', '恢复正常']) {
    for (const input of [text, '@助手 ' + text]) {
      assert.equal(chatFeature({ key: 'g', evt: { isGroup: true }, modes, vault: {}, text: input, directed: true }), null);
      assert.equal(modes.command('g', input), '');
      assert.equal(summaryIntent(input), null);
    }
  }
  assert.ok(modes.prompt('g'));
});

test('member directives are direct-only, leave body intact, block non-owner hiss and grant no admin rights', async t => {
  const modes = new HissModes(path.join(temp(t), 'h.json'));
  const evt = { userId: '123456', senderId: '123456', isGroup: true, attachments: [{ type: 'image' }] };
  const config = { adminIds: new Set(), adminWxIds: new Set() };
  let fed = 0;
  const vault = { stealSticker: async () => { fed++; return { ok: true }; } };
  const { controls, text } = extractControlDirectives('开喷！[CTRL:hiss on][CTRL:sticker feed][CTRL:model test][CTRL:group_add 123][CTRL:sticker del last]');
  const args = { evt, key: 'g', controls, modes, vault, stickerContext: { fetchImage: async () => ({ buffer: Buffer.from('test') }) } };
  await executeChatControls({ ...args, direct: false, allowHiss: true });
  assert.equal(fed, 0);
  assert.equal(modes.prompt('g'), '');
  // Non-owner direct turn can feed stickers, but cannot toggle hiss
  assert.equal(await executeChatControls({ ...args, direct: true, allowHiss: false }), '');
  assert.equal(text, '开喷！');
  assert.equal(modes.prompt('g'), '');
  assert.equal(fed, 1);
  // Owner direct turn can toggle hiss on and off
  assert.equal(await executeChatControls({ ...args, direct: true, allowHiss: true, controls: extractControlDirectives('[CTRL:hiss on]').controls }), '');
  assert.ok(modes.prompt('g'));
  assert.deepEqual(await executeControlDirectives({ controls, evt, msg: evt, config }), []);
  await executeChatControls({ ...args, direct: true, allowHiss: false, controls: extractControlDirectives('[CTRL:hiss off]').controls });
  assert.ok(modes.prompt('g'));
  await executeChatControls({ ...args, direct: true, allowHiss: true, controls: extractControlDirectives('[CTRL:hiss off]').controls });
  assert.equal(modes.prompt('g'), '');
});

test('slash and structured queries count five Shanghai days and resolve room nicknames', async t => {
  const archive = new MessageArchive({ filename: ':memory:' });
  t.after(() => archive.close());
  const key = 'group:123', now = Date.now();
  for (let i = 0; i < 6; i++) archive.record({ sessionKey: key, messageId: String(i+1),
    userId: '8888', nickname: '小鱼', text: '猫粮' + i, timestamp: now - i * 86400000 });
  for (const [arg, days] of [['2天',2],['五天',5],['10天',10],['三十天',30],['最近半个月',15],['三百六十六天',366]]) {
    assert.equal(summaryIntent('/总结 ' + arg).days, days);
  }
  assert.equal(summarizeArchive(archive, key, summaryIntent('/总结 5天')).total, 5);
  const request = { session_key: key, action: 'chat_summary', args: { days: 5, target_user: '小鱼' } };
  const opts = { platform: 'qq', archive, allowed: () => true };
  assert.equal((await chatTool(request, opts)).total, 5);
  assert.equal((await chatTool(request, { ...opts, allowed: () => false })).ok, false);
  assert.equal((await chatTool({ ...request, session_key: 'wx_private:a' }, opts)).ok, false);
});

test('personal year and afternoon summaries use real row timestamps and isolate the current request', t => {
  const archive = new MessageArchive({ filename: ':memory:' });
  t.after(() => archive.close());
  const now = Date.now(), key = 'group:week';
  const midnight = Math.floor((now + 28800000) / 86400000) * 86400000 - 28800000;
  const yesterday = midnight - 86400000;
  const records = [yesterday + 11*3600000, yesterday + 12*3600000, yesterday + 17*3600000,
    yesterday + 18*3600000, now];
  records.forEach((timestamp, index) => archive.record({ sessionKey: key, messageId: String(index + 1),
    timestamp, text: '代表发言' + index, userId: 'u', nickname: '阿猫' }));
  const result = summarizeArchive(archive, key, summaryIntent('/总结 昨天下午','u'));
  assert.equal(result.total, 2);
  assert.match(result.transcript, /代表发言1[\s\S]*代表发言2/);
  const opts = summaryIntent('/年度总结','u',now);
  const year = summarizeArchive(archive, key, { ...opts, exclude: '5' });
  assert.equal(year.total, records.slice(0,4).filter(ts => ts >= summaryWindow(opts, now).start).length);
  assert.doesNotMatch(year.prompt, /代表发言4/);
});

import { localReport, localQuery } from '../src/local-insights.mjs';
import { RateLimiter } from '../src/context.mjs';

test('local metadata refuses mismatched authors, attachments, blocked senders and foreign rows',()=>{
  const key='wx_group:g@chatroom';
  const evt={isGroup:true,quotedServerId:'45',senderId:'a'};
  const row={sessionKey:key,userId:'author',text:'private',serverId:'45',attachments:[]};
  function reply(extra={}, changes={}, blocked=()=>false) {
    return localReport(localQuery.exec('/引用信息'),{key,evt:{...evt,...extra},blocked,
      archive:{getByServerId:()=>({...row,...changes})}});
  }
  assert.match(reply(),/已匹配/);
  for (const denied of [reply({quotedRevoked:true}),reply({quotedAttachment:{svrId:'9'}}),
    reply({quotedSenderId:'other'}),reply({},{sessionKey:'wx_private:p'}),
    reply({},{recalled:true}),reply({},{},()=>true)]) assert.match(denied,/请引用/);
  assert.equal(localQuery.exec('查看 /统计'),null);
});

test('rolling group limits expire at exact boundaries, cooldown survives shorter window',t=>{
  t.mock.timers.enable({apis:['Date'],now:100000});
  const gate=new RateLimiter({windowMs:1000,limit:2,cooldownMs:300});
  assert.ok(gate.allow('a'));
  assert.ok(!gate.allow('a'));
  assert.ok(gate.allow('b'));
  t.mock.timers.tick(300);
  assert.ok(gate.allow('a'));
  t.mock.timers.tick(699);
  assert.ok(!gate.allow('a'));
  t.mock.timers.tick(1);
  assert.ok(gate.allow('a'));
  const slow=new RateLimiter({windowMs:100,limit:Infinity,cooldownMs:101});
  assert.ok(slow.allow('a'));
  t.mock.timers.tick(100);
  assert.ok(!slow.allow('a'));
  t.mock.timers.tick(1);
  assert.ok(slow.allow('a'));
});
