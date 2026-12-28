import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { RemoteReminderWatcher } from '../src/job-watcher.mjs';

const WX_SRC = fileURLToPath(new URL('../src/', import.meta.url));

test('relative imports resolve inside the distribution and every module loads', async () => {
  for (const name of fs.readdirSync(WX_SRC, { recursive: true }).filter(n => n.endsWith('.mjs'))) {
    const code = fs.readFileSync(path.join(WX_SRC, name), 'utf8');
    for (const [, spec] of code.matchAll(/(?:from |import\()['"]([.][^'"]+)/g)) {
      const target = fs.realpathSync(path.resolve(WX_SRC, path.dirname(name), spec));
      assert.ok(target.startsWith(fs.realpathSync(WX_SRC) + path.sep), name + ' imports outside src');
    }
    await import(pathToFileURL(path.join(WX_SRC, name)));
  }
});

test('RemoteReminderWatcher validates transport-scoped deliveries and dedupes', async () => {
  const delivered = [];
  const watcher = new RemoteReminderWatcher({ host: '127.0.0.1', user: 'root' }, {
    transport: 'wechat',
    onDelivery: async item => {
      delivered.push(item);
      return true;
    },
    log: () => {},
  });

  const validId = '0123456789abcdef0123456789abcdef';
  const validWx = {
    task_id: validId,
    delivery_id: `${validId}:1797300000000000`,
    session_key: 'wx_private:wxid_demo_contact_1',
    kind: 'remind',
    text: '⏰ 到时间啦，提醒你：喝水',
  };
  const wrongTransport = {
    ...validWx,
    session_key: 'private:8000000700',
  };
  const badDeliveryId = {
    ...validWx,
    delivery_id: 'ffffffffffffffffffffffffffffffff:1797300000000000',
  };

  assert.equal(watcher._validDelivery(validWx), true);
  assert.equal(watcher._validDelivery(wrongTransport), false);
  assert.equal(watcher._validDelivery(badDeliveryId), false);
  assert.equal(watcher._validDelivery({ ...validWx, text: '   ' }), false);

  const acked = [];
  watcher._ackRemoteDelivery = async id => { acked.push(id); };
  watcher._runRemotePollScript = async () => [validWx, validWx, wrongTransport, badDeliveryId];
  await watcher._pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].delivery_id, validWx.delivery_id);
  assert.ok(acked.includes(validWx.delivery_id));

  // Failed delivery is NOT remembered or acked (preserves retry eligibility)
  const retryId = 'abcdef0123456789abcdef0123456789';
  const retryItem = { ...validWx, task_id: retryId, delivery_id: `${retryId}:8000000000000711` };
  let failOnce = true;
  watcher.onDelivery = async item => {
    if (failOnce) { failOnce = false; return false; }
    delivered.push(item);
    return true;
  };
  watcher._runRemotePollScript = async () => [retryItem];
  await watcher._pollOnce();
  assert.equal(delivered.length, 1);
  assert.equal(watcher.deliveredIds.has(retryItem.delivery_id), false);
  await watcher._pollOnce();
  assert.equal(delivered.length, 2);
  assert.equal(watcher.deliveredIds.has(retryItem.delivery_id), true);

  // Stop prevents further polling
  await watcher.stop();
  let polledAfterStop = false;
  watcher._runRemotePollScript = async () => {
    polledAfterStop = true;
    return [];
  };
  await watcher._pollOnce();
  assert.equal(polledAfterStop, false);
});

test('timed out reminder remains reserved through late success and retries only its ack', async () => {
  const task = '1'.repeat(32);
  const item = { task_id: task, delivery_id: task + ':123', session_key: 'group:12345', kind: 'remind', text: 'wake' };
  let complete, sends = 0, acks = 0;
  const watcher = new RemoteReminderWatcher({ host: 'test' }, {
    transport: 'qq', deliveryTimeoutMs: 10, log() {},
    onDelivery: () => { sends++; return new Promise(resolve => { complete = resolve; }); },
  });
  watcher._runRemotePollScript = async () => [item];
  watcher._ackRemoteDelivery = async () => { acks++; };
  await Promise.all([watcher._pollOnce(), new Promise(resolve => setTimeout(resolve, 25))]);
  await watcher._pollOnce();
  assert.equal(sends, 1);
  assert.equal(acks, 0);
  complete(true);
  await new Promise(resolve => setImmediate(resolve));
  await watcher._pollOnce();
  assert.equal(sends, 1);
  assert.equal(acks, 1);
  await watcher.stop();
});
