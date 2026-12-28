import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as tick } from 'node:timers/promises';
import { GeminiQuiet, geminiRemaining, readUsage } from '../src/gemini-quiet.mjs';
import { AgyStreamPool } from '../src/agy-stream.mjs';
import { RemoteJobWatcher, RemoteReminderWatcher } from '../src/job-watcher.mjs';
import { SessionQueue } from '../src/queue.mjs';

const weekly = { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.0892 };
const short = { id: 'gemini-5h', window: '5h', remaining_fraction: 0.111 };
const snapshot = (...buckets) => ({ status: 'SUCCESS', command: { data: { groups: [{ buckets }] } } });
const full = snapshot(weekly, short);
const empty = snapshot(weekly, { id: 'gemini-5h', window: '5h' });
const abort = { name: 'AbortError' };
function fixture(initial = full, statePath, env = { WECHAT_GEMINI_QUIET_ENABLED: '1' }) {
  const f = { value: initial, time: 1800000000000, calls: 0 };
  f.gate = new GeminiQuiet({ env, statePath, now: () => f.time, query: async () => {
    f.calls++;
    if (f.value instanceof Error) throw f.value;
    return f.value;
  } });
  f.change = value => { f.time += 3000; f.value = value; return f.gate.refresh(); };
  return f;
}

test('only the exact string 1 opts into Gemini quiet', async () => {
  for (const value of [undefined, '', '0', 'true', 'yes', '01', ' 1', '1 ', 1, true, '1']) {
    const env = value === undefined ? {} : { WECHAT_GEMINI_QUIET_ENABLED: value };
    const f = fixture(empty, undefined, env);
    await f.gate.refresh();
    assert.equal(f.calls, value === '1' ? 1 : 0);
    assert.equal(f.gate.allowed, value !== '1');
  }
});

test('disabled quiet ignores persisted depletion and drops without polling or timers', async t => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'quiet-')), 'state.json');
  const old = fixture(empty, file);
  await old.gate.refresh();
  const job = { job_id: 'old' };
  assert.equal(old.gate.suppress(job, old.gate.signal), true);
  const saved = readFileSync(file, 'utf8');
  const timer = t.mock.method(globalThis, 'setTimeout', () => assert.fail('unexpected quiet timer'));
  for (const env of [{}, { WECHAT_GEMINI_QUIET_ENABLED: '0' }]) {
    const f = fixture(empty, file, env), g = f.gate;
    assert.equal(g.statePath, undefined);
    assert.equal(g.allowed, true);
    assert.equal(g.wasQuiet(old.time), false);
    assert.equal(g.suppress(job, old.gate.signal), false);
    assert.equal(g.suppress({ delivery_id: 'new:1' }, old.gate.signal), false);
    await g.start();
    await g.guard();
    await g.refresh();
    await g.afterTurn(true);
    await g.afterTurn(false);
    const echo = message => message;
    assert.equal(g.bind(echo), echo);
    assert.equal(g.scope(() => g.allowed, old.gate.signal), true);
    g.persist();
    g.stop();
    assert.equal(f.calls, 0);
    assert.equal(g.flight, undefined);
    assert.equal(timer.mock.callCount(), 0);
    assert.equal(readFileSync(file, 'utf8'), saved);
  }
});

test('only numeric Gemini windows from SUCCESS, including omitted scalar zero', () => {
  assert.equal(geminiRemaining(full), 0.0892);
  assert.equal(geminiRemaining(empty), 0);
  assert.equal(geminiRemaining(snapshot({ ...weekly, remaining_fraction: 0 })), 0);
  assert.equal(geminiRemaining(snapshot({ id: 'gemini-weekly', window: 'weekly' })), 0);
  assert.equal(geminiRemaining(snapshot({ ...short, remaining_fraction: 0 })), 0);
  for (const v of [null, '', '0', -1, 2, NaN, false]) {
    assert.equal(geminiRemaining(snapshot(weekly, { ...short, remaining_fraction: v })), null);
  }
  assert.equal(geminiRemaining(snapshot(weekly, { ...short, id: 'claude-5h' }, { id: 'codex-weekly' })), null);
  assert.equal(geminiRemaining(snapshot({ ...short, window: 'weekly' })), null);
  assert.equal(geminiRemaining({ ...empty, status: 'ERROR' }), null);
  assert.equal(geminiRemaining('429 Gemini quota exhausted'), null);
});

test('SSH uses one literal remote command and strict host checks', async () => {
  const result = await readUsage({ host: 'offline.invalid', user: 'test' }, async (exe, args, opts) => {
    assert.equal(exe, 'ssh');
    assert.deepEqual(args.slice(-3), ['--', 'test@offline.invalid', 'agy usage --json']);
    assert.ok(args.includes('StrictHostKeyChecking=yes') && args.includes('BatchMode=yes'));
    assert.ok(opts.timeout > 15000 && opts.timeout <= 30000);
    return { stdout: JSON.stringify(full) };
  });
  assert.deepEqual(result, full);
});

test('startup and concurrent checks share one query, faster near empty', async t => {
  const f = fixture(snapshot({ ...weekly, remaining_fraction: 0.8 }, { ...short, remaining_fraction: 0.7 }));
  const g = f.gate;
  t.after(() => g.stop());
  await Promise.all([g.start(), g.refresh(), ...Array.from({ length: 100 }, () => g.guard())]);
  assert.equal(f.calls, 1);
  const normal = g.due - f.time;
  await f.change(full);
  const low = g.due - f.time;
  await f.change(snapshot(weekly, { ...short, remaining_fraction: 0.01 }));
  assert.ok(normal > low && low > g.due - f.time);
  await Promise.all([g.guard(), g.guard()]);
  assert.equal(f.calls, 3);
});

test('scheduled polling automatically recovers only on a complete positive snapshot', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(empty);
  t.after(() => f.gate.stop());
  await f.gate.start();
  const at = f.time;
  for (const value of [new Error('offline'), snapshot(weekly), full]) {
    assert.equal(f.gate.allowed, false);
    f.value = value;
    const delay = f.gate.due - f.time;
    f.time += delay;
    t.mock.timers.tick(delay);
    await tick();
  }
  assert.equal(f.calls, 4);
  assert.ok(f.gate.allowed && f.gate.wasQuiet(at + 1000));
});

test('persistent latch survives restart, 429, network failure and incomplete recovery', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'quiet-')), 'state.json');
  const a = fixture(new Error('429'), file);
  await a.gate.refresh();
  assert.equal(a.gate.allowed, true);
  await a.change(empty);
  assert.equal(a.gate.allowed, false);
  const b = fixture(new Error('offline'), file);
  await b.gate.refresh();
  await b.change(snapshot(short));
  await b.change({ status: 'ERROR' });
  assert.equal(b.gate.allowed, false);
  await b.change(full);
  assert.ok(b.gate.allowed && fixture(full, file).gate.allowed);
});

test('queued work cannot cross a quiet interval, new work can', async () => {
  const f = fixture(), g = f.gate, queue = new SessionQueue(1);
  await g.refresh();
  const wait = Promise.withResolvers();
  const first = queue.enqueue('a', () => wait.promise);
  const stale = g.scope(() => queue.enqueue('a', () => g.guard()));
  await f.change(empty);
  await f.change(full);
  wait.resolve();
  await first;
  await assert.rejects(stale, abort);
  await g.scope(() => queue.enqueue('a', () => g.guard()));
});

test('AGY failure confirms depletion before fallback and blocks generation', async t => {
  const f = fixture(), g = f.gate;
  await g.refresh();
  const pool = new AgyStreamPool({}, { quiet: g });
  t.after(() => pool.closeAll());
  let calls = 0;
  pool.workers.set('a', { sandbox: true, model: 'mock', allowAdminOps: false, turnsSent: 0,
    async sendTurn() { calls++; throw new Error('temporary'); }, destroy() {} });
  f.value = empty;
  const turn = () => pool.sendTurn({ sessionKey: 'a', model: 'mock', prompt: 'synthetic' });
  await assert.rejects(turn, abort);
  await assert.rejects(turn, abort);
  await assert.rejects(() => g.guard(), abort);
  assert.equal(calls, 1);
});

test('near-zero final turn rechecks before returning generated content', async t => {
  const f = fixture(snapshot(weekly, { ...short, remaining_fraction: 0.01 }));
  await f.gate.refresh();
  const pool = new AgyStreamPool({}, { quiet: f.gate });
  t.after(() => pool.closeAll());
  pool.workers.set('a', { sandbox: true, model: 'mock', allowAdminOps: false, turnsSent: 0,
    async sendTurn() { return { response: 'never deliver' }; }, destroy() {} });
  f.value = empty;
  await assert.rejects(() => pool.sendTurn({ sessionKey: 'a', model: 'mock', prompt: 'synthetic' }), abort);
  assert.equal(f.gate.allowed, false);
});

test('a poll overlapping depletion and recovery cannot enqueue stale work', async t => {
  const f = fixture(), quiet = f.gate;
  await quiet.refresh();
  const pending = Promise.withResolvers();
  let sends = 0;
  const jobs = new RemoteJobWatcher({}, { quiet, onJobFinished: async () => { sends++; return true; } });
  t.after(() => jobs.stop());
  jobs._markNotified = async ids => ids;
  jobs._runRemotePollScript = () => pending.promise;
  const checking = jobs._pollOnce();
  await f.change(empty);
  await f.change(full);
  pending.resolve({ finished: [{ job_id: 'queued' }], running_jobs: [] });
  await checking;
  await jobs._pollOnce();
  assert.equal(sends, 0);
  assert.equal(jobs.deliveredLocally.size, 0);
});

test('suppressed jobs and reminders neither acknowledged nor replayed after recovery', async t => {
  const f = fixture(empty), quiet = f.gate;
  await quiet.refresh();
  let rows = [{ job_id: 'old' }], reminders = [];
  const sent = [], ack = [];
  const jobs = new RemoteJobWatcher({}, { quiet, onJobFinished: async j => { sent.push(j.job_id); return true; } });
  jobs._runRemotePollScript = async () => ({ finished: rows, running_jobs: [] });
  jobs._markNotified = async ids => { ack.push(...ids); return ids; };
  const r = new RemoteReminderWatcher({ host: 'offline.invalid' }, { quiet, transport: 'qq',
    onDelivery: async item => { sent.push(item.delivery_id); return true; } });
  t.after(async () => { jobs.stop(); await r.stop(); });
  const reminder = n => ({ delivery_id: 'a'.repeat(32) + ':' + n, task_id: 'a'.repeat(32), kind: 'remind', text: 'test', session_key: 'private:123' });
  reminders = [reminder(1)];
  r._runRemotePollScript = async () => reminders;
  r._ackRemoteDelivery = async id => ack.push(id);
  await jobs._pollOnce();
  await r._deliverBatch();
  assert.deepEqual(sent, []);
  assert.equal(jobs.failedDeliveryAttempts.size + jobs.deliveredLocally.size + r.deliveredIds.size, 0);
  rows.push({ job_id: 'late', finished_at: (f.time + 500) / 1000 });
  reminders.push(reminder((f.time + 500) * 1000));
  await f.change(full);
  rows.push({ job_id: 'new' });
  reminders.push(reminder(2));
  await jobs._pollOnce();
  await r._deliverBatch();
  assert.deepEqual(sent, ['new', reminder(2).delivery_id]);
  assert.deepEqual(ack, sent);
});

import { WeChatClient } from '../src/wechat-client.mjs';
import { createBridge } from '../src/index.mjs';
import { Readable } from 'node:stream';

test('WeChat sends normally with quiet disabled and a zero quota fixture', async () => {
  const f = fixture(empty, undefined, {});
  let writes = 0;
  const client = new WeChatClient({ sendEnabled: true, quiet: f.gate, driverUrl: 'http://offline.invalid', token: 'fake',
    fetchImpl: async () => { writes++; return Response.json({ ok: true }); } });
  await client.sendText({ chatId: 'test', chatName: 'mock', text: 'hello', isGroup: false });
  assert.equal(writes, 1);
  assert.equal(f.calls, 0);
});

test('WeChat final transport blocks text, sticker, image, file and transfer, then recovers', async () => {
  const f = fixture(empty), quiet = f.gate;
  await quiet.refresh();
  let writes = 0;
  const client = new WeChatClient({ sendEnabled: true, transferEnabled: true, quiet, driverUrl: 'http://offline.invalid', token: 'fake',
    fetchImpl: async () => { writes++; return Response.json({ ok: true }); } });
  const target = { chatId: 'test', chatName: 'mock', text: 'error', isGroup: false, imagePath: 'a', filePath: 'b', transferId: 't' };
  for (const method of ['sendText', 'sendSticker', 'sendImage', 'sendFile', 'claimTransfer']) {
    await assert.rejects(() => client[method](target), abort);
  }
  assert.equal(writes, 0);
  await f.change(full);
  await client.sendText(target);
  assert.equal(writes, 1);
});

test('WeChat a delayed driver retry cannot escape a quiet interval', async () => {
  const f = fixture(), quiet = f.gate;
  await quiet.refresh();
  let attempts = 0;
  const client = new WeChatClient({ sendEnabled: true, transferEnabled: true, quiet, driverUrl: 'http://offline.invalid', token: 'fake',
    fetchImpl: async () => {
      attempts++;
      await f.change(empty);
      await f.change(full);
      return Response.json({ code: 'sender_busy', retryAfterSec: 0 }, { status: 503 });
    } });
  await assert.rejects(() => client.request('/send', { text: 'test' }), abort);
  assert.equal(attempts, 1);
});

test('WeChat synthetic inbound without listening: admin, private, group, command, pat, recovery', async t => {
  const f = fixture(), quiet = f.gate;
  await quiet.refresh();
  const dir = mkdtempSync(path.join(tmpdir(), 'wx-quiet-'));
  let commands = 0, generated = 0;
  const sent = [], history = [];
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://offline.invalid', token: 'fake',
    fetchImpl: async () => { throw new Error('unexpected transport'); } });
  client.getHealth = async () => { commands++; return { ok: true }; };
  client.sendText = async msg => { sent.push(msg.text); return { ok: true }; };
  client.recordOutgoing = msg => history.push(msg);
  const config = { sessionStorePath: path.join(dir, 'sessions.json'), wechatBridgeToken: 'fake',
    adminWxIds: new Set(['filehelper']), allowedGroups: { allowAll: true }, allowedPrivate: { allowAll: true },
    debounceMs: 5000, maxReplyChunkChars: 1000, privateMaxBubbles: 2, groupMaxBubbles: 2 };
  const bridge = await createBridge({ client, config, integrations: { remoteEnabled: true, mediaEnabled: true,
    quiet, queue: {}, Watcher: class {}, store: { get: () => ({}) }, groupBlacklist: { isBlocked: () => false },
    messageArchive: { record: () => {}, getRecent: () => [] }, vault: { enabled: false }, heartflow: {},
    enqueue: task => task(), run: async () => { generated++; return { text: 'mock' }; }, split: s => [s],
  } });
  t.after(() => bridge.shutdown());
  assert.equal(bridge.server.listening, false);
  let id = 0;
  const post = async (text, isGroup = false, extra = {}) => {
    const evt = { messageId: String(++id), senderId: 'filehelper', selfId: 'bot', chatId: isGroup ? 'g@chatroom' : 'filehelper',
      chatName: 'mock', isGroup, text, ...extra };
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(evt))]), {
      url: '/inbound', method: 'POST', headers: { authorization: 'Bearer fake' },
    });
    const reply = Promise.withResolvers();
    bridge.server.emit('request', req, { writeHead(s) { this.status = s; }, end() { reply.resolve(this.status); } });
    assert.equal(await reply.promise, 202);
    await tick();
  };
  await post('queued');
  await f.change(empty);
  for (const group of [true, false]) {
    await post('/ping', group, { isAtSelf: true });
    await post('/reset', group);
    await post('hello', group, { senderId: 'member' });
    await post('', group, { pat: { fromUsername: 'filehelper', pattedUsername: 'bot' } });
  }
  assert.deepEqual([commands, generated, sent.length, history.length], [0, 0, 0, 0]);
  await f.change(full);
  await post('/ping');
  await bridge.shutdown();
  assert.deepEqual([commands, generated, sent.length, history.length], [1, 0, 1, 1]);
});
