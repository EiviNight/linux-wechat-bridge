import test from 'node:test';
import assert from 'node:assert/strict';
import { HeartflowEngine, ReplyDensityManager } from '../src/heartflow.mjs';

function makeEngine({
  replyThreshold = 0.62,
  densityWindowSec = 900,
  densityMaxReplies = 6,
  densitySoftLimitRatio = 0.6,
  minReplyIntervalSec = 25,
  activeWindowSec = 60,
  maxProactivePerHour = 20,
  draw = 0.5,
  judgePayload = null,
} = {}) {
  let randomCalls = 0;
  let judgeCalls = 0;
  let lastRequestBody = null;
  let drawVal = draw;
  let nextPayload = judgePayload || {
    reason: '有趣的公开话题',
    addressed: false,
    relevance: 8,
    willingness: 8,
    social: 8,
    timing: 8,
    continuity: 5,
  };

  const engine = new HeartflowEngine({
    apiKey: 'test-only',
    replyThreshold,
    wakeInterjectThreshold: 0.74,
    densityWindowSec,
    densityMaxReplies,
    densitySoftLimitRatio,
    minReplyIntervalSec,
    activeWindowSec,
    maxProactivePerHour,
    randomImpl: () => {
      randomCalls++;
      return typeof drawVal === 'function' ? drawVal() : drawVal;
    },
    fetchImpl: async (_url, init) => {
      judgeCalls++;
      lastRequestBody = JSON.parse(init.body);
      const p = typeof nextPayload === 'function' ? nextPayload(lastRequestBody) : nextPayload;
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify(p) } }],
        }),
      };
    },
  });

  return {
    engine,
    setDraw: v => { drawVal = v; },
    setPayload: v => { nextPayload = v; },
    draws: () => randomCalls,
    judges: () => judgeCalls,
    lastBody: () => lastRequestBody,
  };
}

test('ReplyDensityManager matches AstrBot group_chat_plus linear soft-limit decay and hints', () => {
  const wx = new ReplyDensityManager(900, 6, 0.6);
  assert.equal(wx.soft, 3);
  assert.equal(wx.getProbabilityFactor(0), 1);
  assert.equal(wx.getProbabilityFactor(3), 1);
  assert.equal(wx.getProbabilityFactor(4), 0.7);
  assert.equal(wx.getProbabilityFactor(5), 0.4);
  assert.equal(wx.getProbabilityFactor(6), 0);

  const qq = new ReplyDensityManager(900, 5, 0.6);
  assert.equal(qq.soft, 3);
  assert.equal(qq.getProbabilityFactor(3), 1);
  assert.equal(qq.getProbabilityFactor(4), 0.55);
  assert.equal(qq.getProbabilityFactor(5), 0);

  const hint0 = wx.getAiHintText(0, null, 1_000_000);
  assert.match(hint0, /\[系统信息-回复密度\]/);
  assert.match(hint0, /暂无/);
  assert.match(hint0, /没有发言/);

  const hint5 = wx.getAiHintText(5, 1_000_000 - 120_000, 1_000_000);
  assert.match(hint5, /2\.00 分钟/);
  assert.match(hint5, /非常频繁/);
});

test('Quiet group passes semantic-qualified message with ZERO random draw and injects density hint into judge prompt', async () => {
  const { engine, draws, judges, lastBody } = makeEngine({ draw: 0.99 });
  const d = await engine.evaluate({
    groupId: 'g1',
    mode: 'proactive',
    recentMessages: [],
    latestBatchText: '群友: 大家快看我刚拼好的模型！',
    now: 1_000_000,
  });
  assert.equal(d.shouldReply, true);
  assert.equal(d.decisionKind, 'proactive_pass');
  assert.equal(judges(), 1);
  assert.equal(draws(), 0, 'factor=1.0 in quiet group must never drop via random draw');
  assert.match(lastBody().messages[0].content, /\[系统信息-回复密度\]/);
  assert.doesNotMatch(lastBody().messages[0].content, /续聊窗口/);
});

test('Gradual soft density decay applies after softLimit and hard-caps unsolicited replies at maxReplies', async () => {
  const { engine, setDraw, draws } = makeEngine({
    densityWindowSec: 900,
    densityMaxReplies: 6,
    densitySoftLimitRatio: 0.6,
    minReplyIntervalSec: 10,
  });
  let now = 2_000_000;
  for (let i = 0; i < 4; i++) {
    engine.markActive('g1', now, { proactive: true });
    now += 30_000;
  }
  // At 4/6 replies -> factor = 0.7
  assert.equal(engine.getGroupReport('g1', now).densityFactor, 0.7);
  setDraw(0.8);
  const decayed = await engine.evaluate({
    groupId: 'g1',
    mode: 'proactive',
    recentMessages: [],
    latestBatchText: '群友: 又聊到一个新梗',
    now,
  });
  assert.equal(decayed.shouldReply, false);
  assert.equal(decayed.skippedBy, 'density_decay');
  assert.equal(draws(), 1);

  setDraw(0.5);
  const passed = await engine.evaluate({
    groupId: 'g1',
    mode: 'proactive',
    recentMessages: [],
    latestBatchText: '群友: 又聊到一个新梗2',
    now: now + 1000,
  });
  assert.equal(passed.shouldReply, true);
  assert.equal(passed.decisionKind, 'proactive_pass');
  // getDecisionBlock must NOT redraw random
  assert.equal(engine.getDecisionBlock('g1', passed, now + 1500), null);
  assert.equal(draws(), 2);

  // Reach hard density cap (6/6) -> unsolicited proactive blocked, expires once window slides
  engine.commitProactiveReply('g1', now + 2000, passed); // 5
  engine.markActive('g1', now + 35_000, { proactive: true }); // 6
  const blocked = await engine.evaluate({
    groupId: 'g1',
    mode: 'proactive',
    recentMessages: [],
    latestBatchText: '群友: 继续聊',
    now: now + 70_000,
  });
  assert.equal(blocked.shouldReply, false);
  assert.equal(blocked.skippedBy, 'proactive_density_limit');
});

test('ordinary addressed messages cannot bypass score, cooldown, hourly or density limits', async () => {
  const { engine, draws } = makeEngine({ densityMaxReplies: 5, maxProactivePerHour: 1, minReplyIntervalSec: 30 });
  const now = 1_000_000;
  engine.commitProactiveReply('g', now);
  engine.callJudge = async () => ({ addressed: true, rawScore: 0.01 });
  for (let i = 1; i <= 8; i++) {
    const d = await engine.evaluate({ groupId: 'g', now: now + i * 16000 });
    assert.equal(d.shouldReply, false);
    assert.equal(d.skippedBy, 'low_score');
  }
  engine.callJudge = async () => ({ addressed: true, rawScore: 1 });
  assert.equal((await engine.evaluate({ groupId: 'g', now: now + 130000 })).skippedBy, 'proactive_hourly_limit');
  engine.markActive('g2', now);
  assert.equal((await engine.evaluate({ groupId: 'g2', now: now + 16000 })).skippedBy, 'reply_cooldown');
  for (let n = 0; n < 4; n++) engine.markActive('g', now + 131000 + n);
  assert.equal((await engine.evaluate({ groupId: 'g', now: now + 170000 })).skippedBy, 'proactive_density_limit');
  assert.equal((await engine.evaluate({ groupId: 'g', mode: 'wake_word', now: now + 170000 })).decisionKind, 'wake_addressed');
  assert.equal(draws(), 0);
});

test('wake fails closed for missing credentials, invalid dimensions and judge backoff', async () => {
  const noKey = new HeartflowEngine();
  assert.equal((await noKey.evaluate({ groupId: 'g', mode: 'wake_word' })).skippedBy, 'no_api_key');
  assert.equal((await noKey.evaluate({ groupId: 'g', mode: 'direct' })).decisionKind, 'direct');
  for (const field of ['relevance', 'willingness', 'social', 'timing', 'continuity']) {
    for (const bad of [null, '10', -1, 11, true]) {
      const { engine, judges } = makeEngine({ judgePayload: {
        addressed: true, relevance: 9, willingness: 9, social: 9, timing: 9, continuity: 9, [field]: bad,
      } });
      const args = { groupId: 'g', mode: 'wake_word' };
      const d = await engine.evaluate(args);
      assert.equal(d.shouldReply, false);
      assert.equal(d.skippedBy, 'judge_error');
      assert.ok(d.error.includes(field));
      assert.equal((await engine.evaluate(args)).skippedBy, 'judge_backoff');
      assert.equal(judges(), 1);
    }
  }
});

test('wake_word mode recognizes wake_addressed and wake_proactive properly', async () => {
  const { engine, setPayload } = makeEngine();
  setPayload({
    reason: '叫猫猫帮忙',
    addressed: true,
    relevance: 8,
    willingness: 8,
    social: 8,
    timing: 8,
    continuity: 5,
  });
  const d1 = await engine.evaluate({
    groupId: 'g1',
    mode: 'wake_word',
    recentMessages: [],
    latestBatchText: '群友: 助手帮我看看这个',
    now: 4_000_000,
  });
  assert.equal(d1.shouldReply, true);
  assert.equal(d1.decisionKind, 'wake_addressed');

  setPayload({
    reason: '提到猫猫且很有趣',
    addressed: false,
    relevance: 9,
    willingness: 8,
    social: 8,
    timing: 8,
    continuity: 5,
  });
  const d2 = await engine.evaluate({
    groupId: 'g1',
    mode: 'wake_word',
    recentMessages: [],
    latestBatchText: '群友: 助手昨晚那个表情太好笑了',
    now: 4_050_000,
  });
  assert.equal(d2.shouldReply, true);
  assert.equal(d2.decisionKind, 'wake_proactive');
});

test('recordMainSkip invalidates the ticket without spending quota or adding a pause', async () => {
  const { engine } = makeEngine();
  const t0 = 5_000_000;
  const d = await engine.evaluate({
    groupId: 'g1',
    mode: 'proactive',
    recentMessages: [],
    latestBatchText: '群友: 随便聊聊',
    now: t0,
  });
  assert.equal(d.decisionKind, 'proactive_pass');
  engine.recordMainSkip('g1', t0 + 1000, d);
  assert.equal(engine.commitProactiveReply('g1', t0 + 2000, d), false);
  const r = engine.getGroupReport('g1', t0 + 2000);
  assert.equal(r.densityCount, 0);
  assert.equal(r.proactiveCountHour, 0);
  assert.equal(engine.getProactiveSendBlock('g1', t0 + 2000), null);
  assert.equal(engine.getProactiveSendBlock('g1', t0 + 10_000), null);
});

test('Heartflow density is scoped by group and resettable', () => {
  const engine = new HeartflowEngine({ enabled: false });
  engine.commitProactiveReply('group1', Date.now());
  assert.ok(engine.getGroupReport('group1').densityCount > 0);
  assert.equal(engine.getGroupReport('group2').densityCount, 0);
  engine.resetGroup('group1');
  assert.equal(engine.getGroupReport('group1').densityCount, 0);
});
