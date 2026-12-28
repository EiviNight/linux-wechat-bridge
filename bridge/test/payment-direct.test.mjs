import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { createBridge } from '../src/index.mjs';

const GROUP = '80000000704@chatroom';
const OWNER = 'wxid_demo_contact_1';

async function makeBridge(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'payment-direct-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({
    WECHAT_BRIDGE_TOKEN: 'secret',
    ADMIN_QQ_ID: '8000000700', WECHAT_ENABLE_TOOLS: 'true', WECHAT_SELF_NAMES: '助手,猫猫,gemini', WECHAT_ADMIN_WXIDS: OWNER, WECHAT_ENABLE_SEND: '1', WECHAT_ENABLE_TRANSFER: '1', WECHAT_TRANSFER_SENDERS: OWNER,
    WECHAT_ALLOWED_GROUPS: GROUP,
    WECHAT_ALLOWED_PRIVATE: OWNER,
    HEARTFLOW_ENABLED: 'true',
    DEBOUNCE_MS: '80',
  });
  config.stickerCachePath = path.join(dir, 'stickers.json');
  config.sessionStorePath = path.join(dir, 'sessions.json');
  config.wechatBridgePort = 0;
  config.wechatBridgeHost = '127.0.0.1';

  const runs = [];
  const sentTexts = [];
  let judgeCalls = 0;
  const sessions = new Map();
  const store = {
    get: async key => sessions.get(key),
    set: async (k, v) => { sessions.set(k, v); },
    upsert: async (k, v) => { sessions.set(k, { ...(sessions.get(k) || {}), ...v }); },
    clearConversation: async k => { sessions.delete(k); },
    delete: async k => { sessions.delete(k); },
    reset: async k => { sessions.delete(k); },
    listSummary: () => [],
  };
  // Simulate saturated Heartflow density (6/6) that blocks all proactive replies
  const heartflow = {
    evaluate: async () => {
      judgeCalls++;
      return { shouldReply: false, decisionKind: 'skip', skippedBy: 'proactive_density_limit', effectiveScore: 0.8, reason: '管理员转账，需回应感谢' };
    },
    shouldReply: async () => {
      judgeCalls++;
      return { shouldReply: false, decisionKind: 'skip' };
    },
    getDecisionBlock: () => ({ reason: 'proactive_density_limit' }),
    getProactiveSendBlock: () => ({ reason: 'reply_cooldown', retryAfterSec: 120 }),
    recordMessage: () => {},
    markActive: () => {},
    commitProactiveReply: () => {},
  };
  class Watcher { watchSession() { return () => {}; } stop() {} }
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'secret' });
  client.sendText = async req => { sentTexts.push(req); return { ok: true }; };
  client.sendImage = async () => ({ ok: true });
  client.sendFile = async () => ({ ok: true });
  client.claimTransfer = async req => ({
    ok: true,
    claimed: true,
    dbConfirmed: true,
    amount: '1.00',
    transferId: req.transferId,
  });

  const bridge = await createBridge({
    config,
    envPath: path.join(dir, '.env'),
    client,
    integrations: { remoteEnabled: true, mediaEnabled: true,
      store,
      queue: { close: async () => {} },
      enqueue: task => task(),
      heartflow,
      vault: null,
      run: async args => {
        runs.push(args);
        return { text: '谢谢助手的1块钱小鱼干喵~', sessionId: 'conv-pay', usage: {} };
      },
      shouldRolloverSession: () => false,
      fetchRemoteMemoryContext: async () => '',
      summarize: async () => '',
      split: text => [text],
      fetchOutboxFile: async () => { throw new Error('no'); },
      Watcher,
      fetchWeChatStickerBuffer: async () => null,
      uploadInboxBuffer: async () => '/tmp/x',
      sshConfig: {},
    },
  });
  t.after(() => bridge.shutdown());
  await bridge.start();
  const port = bridge.server.address().port;
  const post = body => fetch(`http://127.0.0.1:${port}/inbound`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { bridge, runs, sentTexts, post, getJudgeCalls: () => judgeCalls };
}

const waitUntil = async (fn, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
};

test('group transfer auto-claim bypasses saturated Heartflow density and thanks sender without admin ops', async t => {
  const { runs, sentTexts, post, getJudgeCalls } = await makeBridge(t);
  const res = await post({
    messageId: `${GROUP}:pay-1`,
    chatId: GROUP,
    chatName: '测试群',
    isGroup: true,
    senderId: OWNER,
    senderName: '测试成员',
    selfId: 'wxid_bot',
    isSelf: false,
    isFileHelper: false,
    isAtSelf: false,
    isQuoteOfSelf: false,
    localType: 49,
    text: '[微信转账: ￥1.00]',
    quotedText: '',
    serverId: '900001',
    attachments: [],
    quotedAttachment: null,
    timestamp: Date.now(),
    wcpay: {
      kind: 'transfer',
      paySubtype: '1',
      isClaimable: true,
      isForSelf: true,
      transferId: 'tx_8000000710',
      feeDesc: '￥1.00',
      amount: '1.00',
      payMemo: '买小鱼干',
      receiverUsername: 'wxid_bot',
    },
  });
  assert.equal(res.status, 202);
  await waitUntil(() => sentTexts.length > 0);
  assert.equal(getJudgeCalls(), 0, 'transfer thank-you must NOT be gated by proactive Heartflow judge');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].allowAdminOps, false, 'payment event must never grant admin ops');
  assert.match(runs[0].prompt, /必须有效回复/);
  assert.match(runs[0].prompt, /微信转账已自动收款/);
  assert.match(sentTexts[0].text, /谢谢助手/);
});

test('group red packet bypasses saturated Heartflow density once per cooldown without admin ops', async t => {
  const { runs, sentTexts, post, getJudgeCalls } = await makeBridge(t);
  const res = await post({
    messageId: `${GROUP}:rp-1`,
    chatId: GROUP,
    chatName: '测试群',
    isGroup: true,
    senderId: OWNER,
    senderName: '测试成员',
    selfId: 'wxid_bot',
    isSelf: false,
    isFileHelper: false,
    isAtSelf: false,
    isQuoteOfSelf: false,
    localType: 49,
    text: '[微信红包: 恭喜发财]',
    quotedText: '',
    serverId: '900002',
    attachments: [],
    quotedAttachment: null,
    timestamp: Date.now(),
    wcpay: {
      kind: 'red_packet',
      title: '恭喜发财',
    },
  });
  assert.equal(res.status, 202);
  await waitUntil(() => sentTexts.length > 0);
  assert.equal(getJudgeCalls(), 0, 'red packet reaction must NOT be gated by proactive Heartflow judge');
  assert.equal(runs.length, 1);
  assert.equal(runs[0].allowAdminOps, false, 'red packet event must never grant admin ops');
});
