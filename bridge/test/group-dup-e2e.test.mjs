import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { bindProvenModules, createBridge } from '../src/index.mjs';

const GROUP = '80000000704@chatroom';
const OWNER = 'wxid_demo_contact_1';
const BOT = 'wxid_demo_contact_2';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function makeGroupBridge(t, { judgeImpl, runImpl, cooldownSec = 2, runAffinityCli, sendImpl, realHeartflow = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'group-dup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = loadConfig({
    WECHAT_BRIDGE_TOKEN: 'secret',
    ADMIN_QQ_ID: '8000000700', WECHAT_ENABLE_TOOLS: 'true', WECHAT_SELF_NAMES: '助手,猫猫,gemini', WECHAT_ADMIN_WXIDS: OWNER,
    WECHAT_ALLOWED_PRIVATE: OWNER, WECHAT_ALLOWED_GROUPS: GROUP,
    HEARTFLOW_ENABLED: 'true',
    ...(realHeartflow && { HEARTFLOW_MIN_INTERVAL_SEC: '120', HEARTFLOW_DENSITY_MAX_REPLIES: '1', SILICONFLOW_API_KEY: 'offline' }),
    DEBOUNCE_MS: '60',
    GROUP_REPLY_COOLDOWN_SEC: String(cooldownSec),
  });
  config.stickerCachePath = path.join(dir, 'stickers.json');
  config.stickerVaultDir = path.join(dir, 'stickers');
  config.sessionStorePath = path.join(dir, 'sessions.json');
  config.wechatBridgePort = 0;
  config.wechatBridgeHost = '127.0.0.1';

  const runs = [];
  const sent = [];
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
  const heartflow = realHeartflow ? bindProvenModules(config).heartflow : {
    shouldReply: async args => judgeImpl ? judgeImpl(args) : { shouldReply: false, decisionKind: 'skip' },
    getProactiveSendBlock: () => null,
    recordMessage: () => {},
    markActive: () => {},
    commitProactiveReply: () => {},
  };
  class Watcher { watchSession() { return () => {}; } stop() {} }
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'secret' });
  client.sendText = async ({ text }) => { sent.push(text); return sendImpl ? sendImpl(text) : { ok: true }; };
  client.sendImage = async () => ({ ok: true });
  client.sendFile = async () => ({ ok: true });

  const bridge = await createBridge({
    config, envPath: path.join(dir, '.env'), client,
    integrations: { remoteEnabled: true, mediaEnabled: true,
      runAffinityCli,
      store, queue: { close: async () => {} }, enqueue: task => task(), heartflow, vault: null,
      run: async args => {
        runs.push(args);
        if (runImpl) return runImpl(args);
        return { text: 'ok', sessionId: 'conv-normal', usage: {} };
      },
      shouldRolloverSession: () => false,
      fetchRemoteMemoryContext: async () => '',
      summarize: async () => '',
      split: text => String(text).split('|||').map(s => s.trim()).filter(Boolean),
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
  return { bridge, runs, sent, post, heartflow, sessions, config };
}

let seq = 0;
const groupMsg = (sender, text, extra = {}) => ({
  messageId: `${GROUP}:${++seq}`,
  chatId: GROUP,
  chatName: '测试群',
  isGroup: true,
  senderId: sender,
  senderName: sender === OWNER ? '助手' : '群友A',
  selfId: BOT,
  isSelf: false,
  isFileHelper: false,
  isAtSelf: false,
  isQuoteOfSelf: false,
  localType: 1,
  text,
  quotedText: '',
  serverId: String(2000 + seq),
  attachments: [],
  quotedAttachment: null,
  timestamp: Date.now(),
  ...extra,
});

test('WeChat delivers owner follow-ups without control privileges and counts only real replies', async t => {
  const responses = ['有一套猫猫', '还有这只[CTRL:heartflow_off][NEON_REQ:测试]', '[SKIP]'];
  const { post, runs, sent, heartflow: { engine } } = await makeGroupBridge(t, {
    realHeartflow: true,
    runImpl: async () => ({ text: responses.shift(), sessionId: 'test', usage: {} }),
  });
  const clock = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => clock() + elapsed);
  engine.callJudge = async () => ({ rawScore: 0.81, addressed: true });
  const window = () => engine.getContinuation(GROUP, OWNER);
  await post(groupMsg(OWNER, '@助手 发个表情', { isAtSelf: true }));
  await t.waitFor(() => assert.ok(window()?.mine === '有一套猫猫'));
  assert.equal(runs[0].allowAdminOps, true);
  elapsed += 28_000;
  await post(groupMsg(OWNER, '看看', { mentions: [{ userId: 'wxid_other' }] }));
  await t.waitFor(() => assert.ok(window()?.misses === 1));
  assert.equal(runs.length, 1);
  await post(groupMsg(OWNER, '你还有哪些表情包发给我看看'));
  await t.waitFor(() => assert.ok(window()?.contReplies === 1));
  assert.equal(runs[1].allowAdminOps, false);
  assert.match(runs[1].prompt, /刚才你回复的同一位群友/);
  assert.deepEqual(sent, ['有一套猫猫', '还有这只']);
  assert.equal(engine.enabled, true);
  assert.equal(window().misses, 0);
  assert.equal(window().mine, '还有这只');
  elapsed += 19_000;
  await post(groupMsg(OWNER, '这几把是啥'));
  await t.waitFor(() => assert.ok(window()?.misses === 1));
  assert.equal(runs[2].allowAdminOps, false);
  assert.equal(sent.length, 2);
  assert.equal(engine.getGroupReport(GROUP).proactiveCountHour, 1);
  assert.equal(engine.getGroupReport(GROUP).densityCount, 2);
  await post(groupMsg(OWNER, '@小明 看看'));
  await t.waitFor(() => assert.ok(window() === null));
  assert.equal(runs.length, 3);
});

test('WeChat opens a single proactive window only for confirmed text across two bubbles', async t => {
  const sender = 'wxid_member';
  const receipts = [{ ok: false }, { dryRun: true }, { ok: true }, { ok: true }];
  let attempts = 0;
  const { post, heartflow: { engine } } = await makeGroupBridge(t, {
    realHeartflow: true,
    sendImpl: () => receipts[attempts++],
    runImpl: async () => ({ text: attempts < 2 ? '试试' : '好呀|||这只怎么样', sessionId: 'test', usage: {} }),
  });
  engine.callJudge = async () => ({ rawScore: 0.81, addressed: true });
  for (let n = 1; n <= 2; n++) {
    await post(groupMsg(sender, '看看' + n));
    await t.waitFor(() => assert.equal(attempts, n));
    assert.equal(engine.getContinuation(GROUP, sender), null);
    assert.equal(engine.getGroupReport(GROUP).densityCount, 0);
  }
  await post(groupMsg(sender, '展示一下'));
  await t.waitFor(() => assert.equal(engine.getContinuation(GROUP, sender)?.mine, '好呀\n这只怎么样'));
  const entry = engine.getContinuation(GROUP, sender);
  assert.equal(entry.theirs, '展示一下');
  assert.equal(entry.contReplies, 0);
  assert.equal(engine.getGroupReport(GROUP).proactiveCountHour, 1);
  assert.equal(attempts, 4);
});

test('e2e stale verdict drops, fresh wake sees both public admin bubbles despite recent reply', async t => {
  let releaseAdminTurn;
  const adminGate = new Promise(resolve => { releaseAdminTurn = resolve; });
  let judgeCalls = 0;

  const { runs, sent, post } = await makeGroupBridge(t, {
    cooldownSec: 15,
    judgeImpl: async ({ latestBatchText }) => {
      judgeCalls++;
      if (latestBatchText.includes('复制粘贴')) {
        return { shouldReply: true, decisionKind: 'proactive_pass', mode: 'proactive', effectiveScore: 0.71, reason: 'mock' };
      }
      if (latestBatchText.includes('问问助手')) {
        return { shouldReply: true, addressed: true, decisionKind: 'wake_addressed', mode: 'wake_word', effectiveScore: 0.83, reason: 'mock' };
      }
      if (latestBatchText.includes('那斜体呢')) {
        return { shouldReply: true, decisionKind: 'proactive_pass', mode: 'proactive', effectiveScore: 0.85, reason: 'mock' };
      }
      return { shouldReply: false, decisionKind: 'skip' };
    },
    runImpl: async args => {
      if (args.allowAdminOps) {
        await adminGate;
        return { text: '助手，这是 Bold Fraktur 喵|||搜花体字生成器就能打出来', sessionId: 'conv-admin', usage: {} };
      }
      return { text: '普通会话回复', sessionId: 'conv-normal', usage: {} };
    },
  });

  // Prime a warm normal group session first so the subsequent normal turn is incremental (!isFreshWindow).
  await post(groupMsg('wxid_member', '@助手 先热个身', { isAtSelf: true }));
  await sleep(150);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].allowAdminOps, false);

  // 1) Owner explicit @ starts isolated adminGroup turn.
  await post(groupMsg(OWNER, '@助手 这个怎么打出来', { isAtSelf: true }));
  await sleep(80);
  assert.equal(runs.length, 2);
  assert.equal(runs[1].allowAdminOps, true);

  // 2) While admin turn is still running, member sends "复制粘贴" -> Heartflow judges proactive_pass BEFORE admin delivers.
  await post(groupMsg('wxid_member', '复制粘贴'));
  await sleep(150);
  assert.ok(judgeCalls >= 1);

  // Release admin turn -> delivers BOTH public bubbles (allow typing delay up to 900ms).
  releaseAdminTurn();
  await sleep(1100);
  assert.equal(runs.length, 2, 'stale proactive_pass judged before admin delivery must be dropped');
  assert.ok(sent.some(s => s.includes('Bold Fraktur')));
  assert.ok(sent.some(s => s.includes('花体字生成器')));

  // The first fresh wake should see both public admin bubbles immediately.
  await post(groupMsg('wxid_member', '问问助手喵'));
  await sleep(250);
  assert.equal(runs[2].allowAdminOps, false);
  assert.equal(runs[2].isFreshWindow, false);
  assert.match(runs[2].prompt, /Bold Fraktur/);
  assert.match(runs[2].prompt, /花体字生成器/);

  await post(groupMsg('wxid_member', '那斜体呢'));
  await sleep(250);
  assert.equal(runs.length, 4, 'Heartflow cleared this proactive turn');
  await post(groupMsg('wxid_member', '@助手 再问一句', { isAtSelf: true }));
  await sleep(200);
  assert.equal(runs.length, 5, 'explicit @ remains independent');
});

test('affinity aliases keep private ranking and return only the group sender score or owner seat', async t => {
  const calls = [];
  const { runs, post, sent } = await makeGroupBridge(t, {
    runAffinityCli: async args => { calls.push(args); return '{"ok":true,"rows":[]}'; },
  });
  for (const name of ['/好感度', '/affinity', '/好感']) {
    await post(groupMsg(OWNER, name + ' wx', { isGroup: false, chatId: OWNER }));
  }
  await post(groupMsg('wxid_member', '/好感'));
  await post(groupMsg(OWNER, '/affinity'));
  await sleep(150);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(args => args.includes('--platform=wx')));
  assert.equal(calls.filter(args => args.includes('--search=wxid_member')).length, 1);
  assert.ok(sent.some(s => s.includes('0 分') && s.includes('初识')));
  assert.ok(sent.some(s => s.includes('管理员不参与好感度排名')));
  assert.ok(sent.every(s => !s.includes('wxid_')));
  assert.equal(runs.length, 0);
});

test('three punctuated skips preserve the session, then two visible bubbles cost one turn', async t => {
  let count = 0, skips = 0, commits = 0;
  const { post, heartflow, runs, sent } = await makeGroupBridge(t, {
    judgeImpl: async () => ({ shouldReply: true, decisionKind: 'proactive_pass' }),
    runImpl: async () => ({ text: ++count <= 3 ? '[SKIP]。' : '收到|||我看看', sessionId: 'stable', usage: {} }),
  });
  heartflow.recordMainSkip = () => { skips++; };
  heartflow.commitProactiveReply = () => { commits++; };
  for (let n = 1; n <= 4; n++) {
    await post(groupMsg('wxid_member', '聊聊' + n));
    await sleep(150);
  }
  assert.equal(skips, 3);
  assert.equal(runs.length, 4);
  assert.equal(runs[3].isFreshWindow, false);
  assert.equal(commits, 1);
  await sleep(950);
  assert.deepEqual(sent, ['收到', '我看看']);
  assert.equal(commits, 1);
});

test('a rejected or simulated first bubble never spends a proactive turn', async t => {
  let commits = 0, attempts = 0;
  const { post, heartflow } = await makeGroupBridge(t, {
    judgeImpl: async () => ({ shouldReply: true, decisionKind: 'proactive_pass' }),
    sendImpl: () => ++attempts === 1 ? { ok: false } : { dryRun: true },
  });
  heartflow.commitProactiveReply = () => { commits++; };
  for (let n = 0; n < 2; n++) {
    await post(groupMsg('wxid_member', '消息' + n));
    await sleep(180);
  }
  assert.equal(attempts, 2);
  assert.equal(commits, 0);
});

test('a nickname-only self quote and an ordinary payment flag cannot enter the direct route', async t => {
  let judged = 0;
  const { post, runs } = await makeGroupBridge(t, {
    judgeImpl: () => { judged++; return { shouldReply: false, decisionKind: 'skip' }; },
  });
  await post(groupMsg('wxid_member', '聊聊', { isQuoteOfSelf: true, quotedText: '没有对应的机器人原文' }));
  await sleep(150);
  await post(groupMsg('wxid_member', '随便说说', { isPaymentDirect: true }));
  await sleep(150);
  assert.equal(runs.length, 0);
  assert.equal(judged, 2);
  await post(groupMsg('wxid_member', '继续', { quotedSenderId: BOT, quotedServerId: '77889', quotedText: '前一句' }));
  await sleep(150);
  assert.equal(runs.length, 1);
  assert.equal(judged, 2);
});

test('wx natural affinity question reaches Gemini without a CLI lookup', async t => {
  const { runs, post } = await makeGroupBridge(t, {
    runAffinityCli: async () => JSON.stringify({ ok: true, rows: [
      { platform: 'wx', chat: GROUP, user_id: 'wxid_member', score: 13 },
    ] }),
  });
  await post(groupMsg('wxid_member', '@助手 好感度查询', { isAtSelf: true }));
  await sleep(180);
  assert.match(runs[0].prompt, /好感度查询/);
  assert.doesNotMatch(runs[0].prompt, /当前群友真实好感度/);
});

test('owner hiss changes persist while replies keep their body and members cannot toggle hiss', async t => {
  const replies = ['哼不听你的[CTRL:hiss on]', '开喷！[CTRL:hiss on]', '才不关[CTRL:hiss off]', '收爪！[CTRL:hiss off]', '在呢'];
  const { runs, sent, post } = await makeGroupBridge(t, { cooldownSec: 0,
    runImpl: async () => ({ text: replies.shift(), sessionId: 'conv', usage: {} }) });
  await post(groupMsg('wxid_member', '@助手 打开哈气模式', { isAtSelf: true }));
  await sleep(180);
  await post(groupMsg(OWNER, '@助手 打开哈气模式骂他一顿', { isAtSelf: true }));
  await sleep(180);
  await post(groupMsg('wxid_member', '@助手 别哈气了', { isAtSelf: true }));
  await sleep(180);
  await post(groupMsg(OWNER, '@助手 别哈气了', { isAtSelf: true }));
  await sleep(180);
  await post(groupMsg('wxid_member', '@助手 你怎么天天发这个表情包', { isAtSelf: true }));
  await sleep(180);
  assert.deepEqual(sent, ['哼不听你的', '开喷！', '才不关', '收爪！', '在呢']);
  assert.doesNotMatch(runs[1].prompt, /本会话已启用哈气模式/);
  assert.match(runs[2].prompt, /本会话已启用哈气模式/);
  assert.match(runs[3].prompt, /本会话已启用哈气模式/);
  assert.doesNotMatch(runs[4].prompt, /本会话已启用哈气模式/);
});
