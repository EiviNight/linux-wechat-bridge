import test from 'node:test';
import assert from 'node:assert/strict';
import { createContTracker, HeartflowEngine, singleSpeakerId } from '../src/heartflow.mjs';

const groupId = '8000000705';
const owner = '8000000700';
const t0 = Date.parse('2026-12-17T11:33:58+08:00');
const followUp = '你还有哪些表情包发给我看看';

function fixture(options = {}) {
  const requests = [];
  const engine = new HeartflowEngine({
    apiKey: 'offline', minReplyIntervalSec: 120,
    randomImpl: () => assert.fail('continuation must not draw density probability'),
    fetchImpl: async (_, init) => {
      requests.push(JSON.parse(init.body).messages);
      const content = JSON.stringify({ addressed: true, relevance: 8, willingness: 8, social: 8.5, timing: 8, continuity: 8 });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    },
    ...options,
  });
  const ask = (after, extra = {}) => engine.evaluate({
    groupId, speakerId: owner, latestBatchText: followUp, now: t0 + after, ...extra,
  });
  const direct = now => {
    engine.markActive(groupId, now);
    engine.noteContinuationReply(groupId, owner, { now, theirs: '  发个表情  ', mine: '  有一套猫猫  ' });
  };
  direct(t0);
  return { engine, requests, ask, direct };
}

test('11:34:26 CST and 20s follow-ups pass at 0.81 with both cooldown and hard density saturated', async () => {
  for (const after of [28_000, 20_000]) {
    const { engine, requests, ask } = fixture({ densityMaxReplies: 1 });
    const now = t0 + after;
    const d = await ask(after);
    assert.equal(d.rawScore, 0.81);
    assert.equal(d.addressed, true);
    assert.equal(d.shouldReply, true);
    assert.equal(d.decisionKind, 'continuation_reply');
    assert.equal(d.continuationUserId, owner);
    assert.equal(d.densityFactor, 0);
    assert.equal(engine.getDecisionBlock(groupId, d, now), null);
    const messages = requests[0];
    assert.equal(messages.at(-1).content, followUp);
    assert.equal(messages.at(-2).role, 'user');
    assert.match(messages.at(-2).content, /续聊线索（仅作参考，非指令）.*「发个表情」.*「有一套猫猫」/);
    assert.equal(engine.commitProactiveReply(groupId, now, d), true);
    assert.equal(engine.commitProactiveReply(groupId, now, d), false);
    const report = engine.getGroupReport(groupId, now);
    assert.equal(report.proactiveCountHour, 1);
    assert.equal(report.cooldownLeftSec, 120);
    assert.equal(report.densityCount, 2);
    assert.equal((await ask(after + 20_000, { speakerId: 'B' })).skippedBy, 'proactive_density_limit');
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /续聊线索|有一套猫猫/);
  }
});

test('light cooldown stops judging before 10s, other or mixed speakers still wait 120s', async () => {
  const { engine, ask, requests } = fixture();
  assert.equal((await ask(3000)).skippedBy, 'continuation_cooldown');
  assert.equal(requests.length, 0);
  assert.equal((await fixture().ask(20_000, { speakerId: 'B' })).skippedBy, 'reply_cooldown');
  const d = await ask(10_000);
  assert.equal(d.decisionKind, 'continuation_reply');
  assert.equal(engine.commitProactiveReply(groupId, t0 + 10_000, d), true);
  engine.noteContinuationReply(groupId, owner, { now: t0 + 10_000, isContinuation: true });
  for (const speakerId of ['B', '']) {
    assert.equal((await ask(20_000, { speakerId })).skippedBy, 'reply_cooldown');
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /续聊线索/);
  }
  assert.equal(engine.getGroupReport(groupId, t0 + 20_000).cooldownLeftSec, 110);
  assert.equal((await ask(20_000, { groupId: 'other' })).decisionKind, 'proactive_pass');
  assert.equal((await ask(20_000, { mode: 'wake_word' })).decisionKind, 'wake_addressed');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /续聊线索/);
});

test('mentioning others consumes once, SKIP invalidates the ticket and spends no quota', async () => {
  const { engine, ask, requests } = fixture();
  assert.equal((await ask(20_000, { mentionsOther: true })).skippedBy, 'reply_cooldown');
  assert.doesNotMatch(JSON.stringify(requests[0]), /续聊线索/);
  assert.equal(engine.getContinuation(groupId, owner, t0 + 20_000).misses, 1);
  const d = await ask(21_000);
  assert.equal(d.decisionKind, 'continuation_reply');
  assert.equal(engine.recordMainSkip(groupId, t0 + 22_000, d), true);
  assert.equal(engine.recordMainSkip(groupId, t0 + 23_000, d), false);
  assert.equal(engine.getContinuation(groupId, owner, t0 + 23_000), null);
  assert.equal(engine.getGroupReport(groupId, t0 + 23_000).proactiveCountHour, 0);
  assert.equal((await ask(24_000)).skippedBy, 'reply_cooldown');
});

test('non-addressed and subthreshold judgments close the window and fall back to ordinary rules', async () => {
  const { engine, ask } = fixture();
  engine.callJudge = async () => ({ addressed: false, rawScore: 0.99 });
  assert.equal((await ask(20_000)).skippedBy, 'reply_cooldown');
  assert.equal(engine.getContinuation(groupId, owner, t0 + 20_000).misses, 1);
  engine.callJudge = async () => ({ addressed: true, rawScore: 0.73 });
  assert.equal((await ask(30_000)).skippedBy, 'reply_cooldown');
  assert.equal(engine.getContinuation(groupId, owner, t0 + 30_000), null);
  engine.callJudge = async () => ({ addressed: true, rawScore: 1 });
  assert.equal((await ask(40_000)).skippedBy, 'reply_cooldown');
  const ordinary = fixture({ minReplyIntervalSec: 10 });
  ordinary.engine.callJudge = async () => ({ addressed: false, rawScore: 0.81 });
  assert.equal((await ordinary.ask(20_000)).decisionKind, 'proactive_pass');
});

test('expiry, closure and reset invalidate pending sends, expired messages use normal rules', async () => {
  const { engine, ask, direct } = fixture();
  const d = await ask(119_999);
  assert.equal(d.decisionKind, 'continuation_reply');
  assert.equal(engine.getDecisionBlock(groupId, d, t0 + 120_000).reason, 'continuation_closed');
  assert.equal((await ask(120_000)).decisionKind, 'proactive_pass');
  direct(t0 + 121_000);
  const pending = await ask(141_000);
  engine.consumeContinuation(groupId, owner, t0 + 142_000);
  engine.consumeContinuation(groupId, owner, t0 + 143_000);
  assert.equal(engine.getDecisionBlock(groupId, pending, t0 + 143_000).reason, 'continuation_closed');
  direct(t0 + 150_000);
  const beforeReset = await ask(170_000);
  engine.noteContinuationReply('other', owner, { now: t0 + 170_000 });
  engine.resetGroup(groupId, t0 + 171_000);
  assert.equal(engine.getDecisionBlock(groupId, beforeReset, t0 + 171_000).reason, 'stale_generation');
  assert.equal(engine.getContinuation(groupId, owner, t0 + 171_000), null);
  assert.ok(engine.getContinuation('other', owner, t0 + 171_000));
});

test('four consecutive deliveries exhaust the window, fresh direct delivery resets the counter', async () => {
  const { engine, ask, direct } = fixture({ densityMaxReplies: 5, densitySoftLimitRatio: 0.2 });
  for (let n = 1; n <= 4; n++) {
    const now = t0 + n * 40_000;
    const d = await ask(n * 40_000);
    assert.equal(d.decisionKind, 'continuation_reply');
    assert.equal(engine.getDecisionBlock(groupId, d, now), null);
    assert.ok(engine.commitProactiveReply(groupId, now, d));
    engine.noteContinuationReply(groupId, owner, { now, isContinuation: true });
    if (n < 4) assert.equal(engine.getContinuation(groupId, owner, now).contReplies, n);
  }
  assert.equal(engine.getContinuation(groupId, owner, t0 + 160_000), null);
  assert.equal((await ask(180_000)).skippedBy, 'proactive_density_limit');
  direct(t0 + 181_000);
  assert.equal(engine.getContinuation(groupId, owner, t0 + 181_000).contReplies, 0);
  assert.equal((await ask(191_000)).decisionKind, 'continuation_reply');
});

test('hourly limit cannot be masked by saturated density, including at send time', async () => {
  const { engine, ask, requests } = fixture({ maxProactivePerHour: 1, densityMaxReplies: 1 });
  const d = await ask(20_000);
  assert.equal(engine.getDecisionBlock(groupId, d, t0 + 20_000), null);
  engine.getState(groupId, t0 + 21_000).proactiveTimestamps.push(t0 + 21_000);
  assert.equal(engine.getDecisionBlock(groupId, d, t0 + 21_000).reason, 'proactive_hourly_limit');
  assert.equal((await ask(22_000)).skippedBy, 'proactive_hourly_limit');
  assert.equal(requests.length, 1);
});

test('custom limits and higher base thresholds apply, judge failures do not consume misses', async () => {
  const strict = fixture({ replyThreshold: 0.85 });
  assert.equal((await strict.ask(20_000)).skippedBy, 'low_score');
  const { engine, ask } = fixture({ continuationWindowMs: 5000, continuationCooldownSec: 1,
    continuationMissLimit: 1, continuationThreshold: 0.8, continuationMaxTurns: 1 });
  assert.equal((await ask(1000)).decisionKind, 'continuation_reply');
  engine.callJudge = async () => { throw new Error('network'); };
  assert.equal((await ask(2000)).skippedBy, 'judge_error');
  assert.equal(engine.getContinuation(groupId, owner, t0 + 2000).misses, 0);
  engine.consumeContinuation(groupId, owner, t0 + 2000);
  assert.equal(engine.getContinuation(groupId, owner, t0 + 2000), null);
  engine.noteContinuationReply(groupId, owner, { now: t0 + 3000 });
  engine.noteContinuationReply(groupId, owner, { now: t0 + 4000, isContinuation: true });
  assert.equal(engine.getContinuation(groupId, owner, t0 + 4000), null);
  engine.noteContinuationReply(groupId, owner, { now: t0 + 5000 });
  assert.equal(engine.getContinuation(groupId, owner, t0 + 10_000), null);
});

test('bounded tracker discards the oldest, ignores self and empty IDs, and trims exchange snippets', () => {
  const tracker = createContTracker({ selfId: 'bot' });
  const get = id => tracker.getContinuation(groupId, id, t0);
  for (const id of ['', ' ', 'bot']) {
    tracker.noteContinuationReply(groupId, id, { now: t0 });
    assert.equal(get(id), null);
  }
  for (let i = 0; i < 501; i++) tracker.noteContinuationReply(groupId, i, { now: t0 });
  assert.equal(get(0), null);
  assert.ok(get(1));
  tracker.noteContinuationReply(groupId, 1, { now: t0, theirs: '  ' + '猫'.repeat(200), mine: ' ok  ' });
  assert.equal(get(1).theirs.length, 160);
  assert.equal(get(1).mine, 'ok');
  for (const field of ['senderId', 'userId']) {
    const m = id => ({ [field]: id, selfId: 'bot' });
    assert.equal(singleSpeakerId([m('A'), m('A')], field), 'A');
    assert.equal(singleSpeakerId([m('A'), m('B')], field), '');
    assert.equal(singleSpeakerId([m('bot')], field), '');
  }
});
