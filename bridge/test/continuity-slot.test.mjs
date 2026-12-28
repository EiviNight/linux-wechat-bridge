import test from 'node:test';
import assert from 'node:assert/strict';
import { AgyStreamPool } from '../src/agy-stream.mjs';
import { loadConfig as loadWechatConfig } from '../src/config.mjs';
import { beforeBatch } from '../src/index.mjs';
test('AGY closed pool refuses new turns before starting workers', async () => {
  const pool = new AgyStreamPool({});
  pool.closeAll();
  await assert.rejects(pool.sendTurn({ sessionKey: 'wx_private:test' }), /closed/);
  assert.equal(pool.workers.size, 0);
});

test('AgyStreamPool.hasWorker distinguishes admin# vs regular slots and ignores closed workers', () => {
  const pool = new AgyStreamPool({ host: '127.0.0.1', user: 'root' }, { maxWorkers: 2 });
  try {
    const key = 'private:8000000700';
    assert.equal(pool.workerSlot(key, false), key);
    assert.equal(pool.workerSlot(key, true), `admin#${key}`);
    assert.equal(pool.hasWorker(key, true), false);
    assert.equal(pool.hasWorker(key, false), false);

    const fakeAdmin = { closed: false, isBusy: false, destroy() { this.closed = true; } };
    pool.workers.set(pool.workerSlot(key, true), fakeAdmin);
    assert.equal(pool.hasWorker(key, true), true);
    assert.equal(pool.hasWorker(key, false), false);

    fakeAdmin.closed = true;
    assert.equal(pool.hasWorker(key, true), false);

    pool.closeSession(key);
    assert.equal(pool.workers.size, 0);
  } finally {
    pool.closeAll();
  }
});

test('beforeBatch cuts off newer messages arriving after batch boundary (same/older/newer ts)', () => {
  const old = { messageId: '100', timestamp: 1700000000000, text: 'old' };
  const msg1 = { messageId: '101', timestamp: 1700000005000, text: 'gpt今天重置吗' };
  const msg2SameTs = { messageId: '102', timestamp: 1700000005000, text: '有没有消息' };
  const msg3Newer = { messageId: '103', timestamp: 1700000006000, text: '还有吗' };
  const msg4OlderSkew = { messageId: '104', timestamp: 1700000004000, text: 'skewed' };

  const res = beforeBatch([old, msg1, msg2SameTs, msg3Newer, msg4OlderSkew], [{ messageId: 101, timestamp: 1700000005000 }]);
  assert.deepEqual(res.map(m => m.messageId), ['100']);

  // Multi-message batch excludes all batch messages and anything after the last batch message.
  const mid = { messageId: '101b', timestamp: 1700000005000, text: 'mid' };
  const resMulti = beforeBatch([old, msg1, mid, msg2SameTs, msg3Newer], [msg1, msg2SameTs]);
  assert.deepEqual(resMulti.map(m => m.messageId), ['100', '101b']);

  // Batch absent from recent falls back to timestamp <= maxBatchTs.
  const absent = beforeBatch([old, msg3Newer], [{ messageId: '999', timestamp: 1700000005000 }]);
  assert.deepEqual(absent.map(m => m.messageId), ['100']);
});

test('default debounceMs is 8000 in WeChat config, still overridable via DEBOUNCE_MS', () => {
  const wxDefault = loadWechatConfig({ WECHAT_BRIDGE_TOKEN: 't' });
  assert.equal(wxDefault.debounceMs, 8000);
  const wxOverride = loadWechatConfig({ WECHAT_BRIDGE_TOKEN: 't', DEBOUNCE_MS: '3500' });
  assert.equal(wxOverride.debounceMs, 3500);

  assert.throws(() => loadWechatConfig({ WECHAT_BRIDGE_TOKEN: 't', DEBOUNCE_MS: '-1' }), /DEBOUNCE_MS/);
});
