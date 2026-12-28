import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildBoundedGroupContext,
  buildAdminGroupBackground,
  mergeRecentWithArchive,
} from '../src/context.mjs';
import { codexCommand, imageIntent } from '../src/job-watcher.mjs';

test('WeChat buildAdminGroupBackground keeps bot self label, quote previews, and summary', () => {
  const now = Date.now();
  const history = [
    { messageId: 'w1', senderId: 'wxid_a', senderName: '阿鳐', timestamp: now - 30_000, text: '核能矩阵永夜极光怎么样' },
    { messageId: 'w2', isSelf: true, senderId: 'wxid_bot', senderName: '助手', timestamp: now - 20_000, text: '这款人马机娘素组很帅' },
    { messageId: 'w3', senderId: 'wxid_demo_contact_1', senderName: '助手', timestamp: now - 10_000, quotedId: 'w1', quotedSenderName: '阿鳐', quotedText: '核能矩阵永夜极光怎么样', text: '查查最新价格' },
  ];
  const bg = buildAdminGroupBackground(history, [], {
    now,
    maxChars: 3000,
    rollingSummary: '群里在讨论200左右机娘模型',
  });
  assert.match(bg, /助手\(你\)/);
  assert.match(bg, /\[回复 阿鳐: 核能矩阵永夜极光怎么样\]/);
  assert.match(bg, /200左右机娘模型/);
});

test('WeChat mergeRecentWithArchive strips recalled quote previews when target was revoked', () => {
  const now = Date.now();
  const archived = [
    { messageId: 'w1', serverId: 's1', senderId: 'u1', senderName: '甲', timestamp: now - 20_000, text: '撤回内容' },
    { messageId: 'w2', serverId: 's2', senderId: 'u2', senderName: '乙', timestamp: now - 10_000, quotedId: 's1', quotedText: '撤回内容', quotedSenderName: '甲', text: '哈哈' },
  ];
  const merged = mergeRecentWithArchive([], archived, {
    isRecalledFn: m => String(m?.messageId) === 's1' || String(m?.serverId) === 's1',
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].quotedText, '');
  assert.equal(merged[0].text, '哈哈');
});

test('WeChat buildBoundedGroupContext and codexCommand vague natural flag work', () => {
  const now = Date.now();
  const out = buildBoundedGroupContext([
    { messageId: '1', senderId: 'wxid_a', senderName: '猫姐姐', timestamp: now - 15_000, text: '想来探探监' },
    { messageId: '2', senderId: 'wxid_b', senderName: '臭区喵', timestamp: now - 5_000, quotedId: '1', text: '新校区才是' },
  ], { now });
  assert.match(out, /\[回复 猫姐姐: 想来探探监\] 新校区才是/);

  const vague = codexCommand('用gpt画一个呀', true);
  assert.equal(vague.isNatural, true);
  assert.equal(imageIntent(vague.task).vague, true);
});
