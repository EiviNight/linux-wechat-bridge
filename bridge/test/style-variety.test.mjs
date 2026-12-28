import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStyleVarietyHint,
  readStyleHint,
} from '../src/style-variety.mjs';

test('other speakers cannot set the assistant style hint', () => {
  const recentMessages = Array(4).fill({ isSelf: false, text: '绝了，又见面了' });
  assert.equal(buildStyleVarietyHint({ recentMessages }), '');
});

test('detects repeated WeChat openers and skips varied replies', () => {
  const repeated = [
    { isSelf: true, text: '笑死，连央视新闻的小渔村40年巨变都翻出来了' },
    { isSelf: true, text: '笑死，原来这是你们管理教官啊，托腮笑得还挺娇羞的' },
  ];
  assert.match(buildStyleVarietyHint({ recentMessages: repeated, isGroup: true }), /「笑死」起手/);

  const varied = [
    { isSelf: true, text: '走啊，你负责架枪当诱饵，本喵负责在桥头蹲着舔包' },
    { isSelf: true, text: '猫姐姐嘴上说着最喜欢我，表情包怎么还是震惊猫猫' },
    { isSelf: true, text: '魔虚罗刚才还在排队呢，你这就把人打包送我啦' },
  ];
  assert.equal(buildStyleVarietyHint({ recentMessages: varied, isGroup: true }), '');
});

test('readStyleHint handles async/sync archive and fallback cleanly', async () => {
  const res = await readStyleHint({
    archive: { async getRecent() { return []; } },
    sessionKey: 'wx_group:1@chatroom',
    fallback: () => [
      { isSelf: true, text: '绝了，这也能中奖' },
      { isSelf: true, text: '绝了，怎么又歪了' },
    ],
    isGroup: true,
  });
  assert.match(res, /「绝了」起手/);
});
