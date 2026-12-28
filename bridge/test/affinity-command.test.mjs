import test from 'node:test';
import assert from 'node:assert/strict';

import { affinityReply } from '../src/affinity-command.mjs';
import { handleLocalCommand } from '../src/commands.mjs';

const emptyResult = JSON.stringify({
  ok: true,
  rows: [],
  more: false,
  owner: false,
});

test('unauthorized affinity requests never call the CLI', async () => {
  const reply = await affinityReply({ authorized: false, isPrivate: true, runAffinityCli: assert.fail });
  assert.match(reply, /管理员/);
});

test('WeChat handleLocalCommand keeps rankings private and grants owner seat for /好感度 and /affinity', async () => {
  const config = { adminWxIds: new Set(['wxid_demo_contact_1']) };
  let calls = 0;
  const runAffinityCli = async args => {
    calls++;
    return JSON.stringify({
      ok: true,
      rows: [{ platform: 'qq', chat: '8000000702', user_id: '12345', display_name: '群友A', score: 7 }],
      more: false,
      owner: false,
    });
  };

  const nonOwner = await handleLocalCommand({
    text: '/好感度',
    evt: { senderId: 'wxid_other', chatId: 'wxid_other', isOwner: false, isGroup: false },
    sessionKey: 'wx_private:wxid_other',
    config,
    runAffinityCli,
  });
  assert.match(nonOwner, /仅限管理员/);
  assert.equal(calls, 0);

  const inGroup = await handleLocalCommand({
    text: '/affinity',
    evt: { senderId: 'wxid_demo_contact_1', isOwner: true, isGroup: true, chatId: '123@chatroom' },
    sessionKey: 'wx_group:123@chatroom',
    config,
    runAffinityCli,
  });
  assert.match(inGroup, /管理员不参与好感度排名/);
  assert.equal(calls, 0);

  const ok = await handleLocalCommand({
    text: '/好感度 qq',
    evt: { senderId: 'wxid_demo_contact_1', isOwner: true, isGroup: false, chatId: 'wxid_demo_contact_1' },
    sessionKey: 'wx_private:wxid_demo_contact_1',
    config,
    runAffinityCli,
  });
  assert.equal(calls, 1);
  assert.match(ok, /QQ群 8000000702 群友A \(12345\) 7/);
});

test('affinityReply rejects invalid page without calling CLI', async () => {
  let calls = 0;
  const reply = await affinityReply({
    authorized: true,
    isPrivate: true,
    argument: 'all --page=0',
    runAffinityCli: async () => {
      calls++;
      return emptyResult;
    },
  });
  assert.match(reply, /页码/);
  assert.equal(calls, 0);
});
