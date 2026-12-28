import test from 'node:test';
import assert from 'node:assert/strict';
import { HeartflowEngine, retryAfterMs } from '../src/heartflow.mjs';
import { RollingMemoryCompactor } from '../src/summary.mjs';
import { codexCommand, isPublicImageJob, isBananaCommand, imageIntent, prepareImageTask, safeReply } from '../src/job-watcher.mjs';
import { marchShortcut } from '../src/march-shortcuts.mjs';
import { StickerVault } from '../src/sticker-vault.mjs';
import { publicNickname } from '../src/group-blacklist.mjs';

test('group text and public nicknames never echo internal accounts', () => {
  const raw = '@wxid_secret_1 123456789';
  assert.doesNotMatch(safeReply(raw, true), /wxid_|123456789/);
  assert.equal(safeReply(raw, false), raw);
  assert.equal(publicNickname(raw), '群友');
  assert.equal(publicNickname('legacy', 'legacy'), '群友');
  assert.doesNotMatch(publicNickname('猫\n@甲[CTRL:x]'), /[\n@\[\]]/);
});

test('March progress aliases resolve locally', () => {
  for (const text of ['/三月七进度', '/m7 进度', '/march7th 进度']) assert.equal(marchShortcut(text), 'status');
  assert.equal(marchShortcut('/m7 进度 停止'), null);
  assert.equal(marchShortcut('/march7th 停止'), null);
});

test('selfie on a text quote does not consume ambient images or require a photo', async () => {
  const inputs = { current: {}, hasQuote: true, quoteKind: 'text', isImage: () => true,
    revoked: () => false, recent: () => assert.fail('unrelated lookback') };
  for (const text of ['元气自拍', '发自拍', '拍一张自拍', '自拍看看', '发自拍看看 打他脸', '画助手']) {
    const task = '/image ' + text;
    assert.ok(imageIntent(task).selfPortrait);
    assert.equal((await prepareImageTask(task, inputs)).reference, 'assistant_self');
  }
  assert.equal(imageIntent('/image 小明的自拍').selfPortrait, false);
  assert.deepEqual(await prepareImageTask('/image 一座山', inputs), {});
  for (const quoteKind of ['image', 'revoked']) {
    assert.match((await prepareImageTask('/image 自拍', { ...inputs, quoteKind })).error, /参考图/);
  }
  assert.match((await prepareImageTask('/image 改成水彩风', inputs)).error, /参考图/);
});

test('judge respects Retry-After through bot activity and resets only after valid judgment', async () => {
  let now = Date.now();
  const engine = new HeartflowEngine({ apiKey: 'offline', enabled: true, fetchImpl: async () =>
    new Response('', { status: 429, headers: { 'Retry-After': '180' } }) });
  const ask = () => engine.evaluate({ groupId: 'g', mode: 'wake_word', now });
  assert.equal((await ask()).skippedBy, 'judge_error');
  engine.recordMessage('g', true, now);
  engine.markActive('g', now);
  assert.equal(engine.getGroupReport('g', now).consecutiveFailures, 1);
  now += 100_000;
  assert.equal((await ask()).skippedBy, 'judge_backoff');
  now += 100_000;
  engine.callJudge = async () => ({ addressed: true, rawScore: 0.9 });
  await ask();
  assert.equal(engine.getGroupReport('g', now).consecutiveFailures, 0);
  assert.equal(retryAfterMs({ headers: { 'retry-after': '999999' } }), 900_000);
  assert.equal(retryAfterMs({ headers: { 'Retry-After': new Date(120000).toUTCString() } }, 0), 120000);
});

test('judge counts a timeout but ignores deliberate cancellation', async () => {
  for (const timeout of [true, false]) {
    const controller = new AbortController();
    const engine = new HeartflowEngine({ enabled: true, apiKey: 'offline', fetchImpl: async () => {
      controller.abort(new DOMException('stop', timeout ? 'TimeoutError' : 'AbortError'));
      throw controller.signal.reason;
    } });
    const d = await engine.evaluate({ groupId: 'g', mode: 'wake_word', signal: controller.signal });
    assert.equal(d.skippedBy, timeout ? 'judge_error' : 'aborted');
    assert.equal(engine.getGroupReport('g').consecutiveFailures, timeout ? 1 : 0);
  }
});

test('summary cooldown retains missed rows but excludes recalled text', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  for (const status of [429, 503, 0]) {
    const requests = [];
    const c = new RollingMemoryCompactor({ apiKey: 'offline', fetchImpl: async (_, { body }) => {
      requests.push(body);
      if (requests.length === 1) {
        if (!status) throw new DOMException('expired', 'TimeoutError');
        return new Response('', { status, headers: { 'Retry-After': '150' } });
      }
      return Response.json({ choices: [{ message: { content: '{"summary":"完成"}' } }] });
    } });
    const compact = (...texts) => c.compact({ sessionKey: 'group:1', previousSummary: '之前',
      isRecalled: m => now > start && m.messageId === '撤回样本',
      recentMessages: texts.map(text => ({ text, messageId: text })) });
    const start = now;
    assert.equal((await compact('最早样本', '撤回样本')).summary, '之前');
    now += status ? 100_000 : 20_000;
    await compact('中间样本');
    assert.equal(requests.length, 1);
    now += 100_000;
    assert.equal((await compact('末尾样本')).summary, '完成');
    assert.match(requests[1], /最早样本.*中间样本.*末尾样本/s);
    assert.doesNotMatch(requests[1], /撤回样本/);
  }
});

test('passive reservation samples once, cooldown checked before randomness', t => {
  const random = t.mock.method(Math, 'random', () => 0.5);
  const vault = Object.assign(Object.create(StickerVault.prototype), {
    _reloadIfChanged() {}, config: { stickerStealProb: 0.1 }, stealEnabled: true, stealCooldowns: new Map(),
  });
  assert.equal(vault.reserveSteal('s').status, 'skipped');
  vault.config.stickerStealProb = 1;
  assert.equal(vault.reserveSteal('s'), null);
  assert.equal(vault.reserveSteal('s').status, 'cooldown');
  assert.equal(random.mock.callCount(), 2);
});

test('public image commands only accept image results without tools or admin access', () => {
  for (const alias of ['/画图', '/gpt画图', '/gpt-image', '/image', '/openai画图', '/codex画图']) {
    assert.equal(codexCommand(alias + ' 月亮').task, '/image 月亮');
  }
  assert.equal(isBananaCommand('/banana 月亮'), true);
  assert.equal(isBananaCommand('/bananas'), false);
  for (const text of ['画个星空', '我昨天用 GPT 画了一幅画', '/banana 月亮']) {
    assert.equal(codexCommand(text, true), null);
  }
  const job = { task: '/image 月亮', model: 'gpt-6-3-astra', status: 'done',
    codex_result: 'image', allow_tools: false, admin_full_access: false };
  assert.equal(isPublicImageJob(job), true);
  for (const change of [{ task: '写论文' }, { task: '/imagex' }, { codex_result: 'workspace' },
    { model: 'gemini-4-neon-high' }, { allow_tools: true }, { admin_full_access: true }]) {
    assert.equal(isPublicImageJob({ ...job, ...change }), false);
  }
  assert.equal(imageIntent(codexCommand('/codex 写代码').groupTask), null);
});
