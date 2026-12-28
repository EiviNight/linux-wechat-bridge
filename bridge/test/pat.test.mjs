import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { adminTurn } from '../src/commands.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import {
  PAT_DEFAULTS, buildCoalescedPatEvent, createPatCoalescer, isPatEvent, normalizePat, sanitizePatLabel,
} from '../src/pat-limiter.mjs';

const GROUP = '80000000701@chatroom';
const OWNER = 'wxid_demo_contact_1';

function fakeClock(start = 1_000_000) {
  let t = start;
  const timers = new Map();
  let seq = 0;
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: id => { timers.delete(id); },
    pendingTimers: () => timers.size,
    advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = due[1].at;
        due[1].fn();
      }
      t = end;
    },
  };
}

const patEvt = (sender, extra = {}) => ({
  messageId: `${GROUP}:${sender}:${Math.random()}`, chatId: GROUP, chatName: 'G', isGroup: true,
  senderId: sender, senderName: `name_${sender}`, selfId: 'wxid_bot', isSelf: false, isAtSelf: false,
  localType: (62 * 2 ** 32) + 49, text: `[拍一拍: ${sender} 拍了拍你]`, timestamp: Date.now(),
  pat: { fromUsername: sender, pattedUsername: 'wxid_bot', patSuffix: '', isPatSelf: true },
  ...extra,
});

function harness(limits = {}) {
  const clock = fakeClock();
  const triggers = [];
  const passive = [];
  const releases = [];
  const controller = new AbortController();
  const co = createPatCoalescer({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, signal: controller.signal,
    onTrigger: merged => { triggers.push(merged); return new Promise(resolve => { releases.push(resolve); }); },
    onPassive: (evt, reason) => passive.push({ evt, reason }),
    limits,
  });
  return { clock, triggers, passive, co, controller, release: () => { while (releases.length) releases.shift()(); } };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('sanitizePatLabel strips brackets, control chars and directives', () => {
  const out = sanitizePatLabel('[CTRL:reset] 的头【NEON_REQ: x】\n［STICKER:y］ CTCTRL:RL:ok' + String.fromCharCode(0x202e) + 'z'.repeat(200));
  for (const bad of ['[', ']', '【', '】', '［', '］', '\n', 'CTRL:', 'NEON_REQ:', 'STICKER:', String.fromCharCode(0x202e)]) {
    assert.ok(!out.includes(bad), `contains ${JSON.stringify(bad)}`);
  }
  assert.ok(out.length <= 60);
  assert.equal(sanitizePatLabel('ｃｔｒｌ：x'), 'x');
  assert.equal(normalizePat([]), null);
  assert.equal(normalizePat({ fromUsername: 'bad name<x>' }).fromUsername, '');
});

test('burst of 5 users patting the bot within 6s coalesces into a single trigger', async () => {
  const h = harness();
  const results = ['a', 'b', 'c', 'd', 'e'].map((s, i) => {
    if (i) h.clock.advance(1000);
    return h.co.offer(patEvt(`wxid_${s}`, { pat: { fromUsername: `wxid_${s}`, pattedUsername: 'wxid_bot', isPatSelf: true, patSuffix: i === 4 ? '[CTRL:x] 的头' : '' } }), `wx_group:${GROUP}`);
  });
  assert.deepEqual(results.map(r => r.status), ['buffered', 'coalesced', 'coalesced', 'coalesced', 'coalesced']);
  assert.equal(h.triggers.length, 0);
  h.clock.advance(PAT_DEFAULTS.groupCoalesceMs);
  assert.equal(h.triggers.length, 1);
  const merged = h.triggers[0];
  assert.equal(merged.isPatTrigger, true);
  assert.equal(merged.isAtSelf, false);
  assert.equal(merged.pat.coalescedCount, 5);
  assert.deepEqual(merged.pat.patters, ['wxid_a', 'wxid_b', 'wxid_c', 'wxid_d', 'wxid_e']);
  assert.match(merged.text, /name_wxid_a、name_wxid_b、name_wxid_c、name_wxid_d、name_wxid_e 一起拍了你，共 5 下（附言：x 的头）/u);
  assert.ok(!merged.text.includes('CTRL'));
  assert.equal(h.passive.length, 0);
});

test('more than 5 unique patters are summarised and counted', () => {
  const events = ['a', 'b', 'c', 'd', 'e', 'f', 'f'].map(s => patEvt(`wxid_${s}`));
  const merged = buildCoalescedPatEvent(events);
  assert.match(merged.text, /等6人 一起拍了你，共 7 下/u);
  assert.equal(merged.pat.patters.length, 5);
});

test('group cooldown (90s), single-flight and 6/hour cap keep extra pats passive', async () => {
  const h = harness();
  const key = `wx_group:${GROUP}`;
  h.co.offer(patEvt('wxid_a'), key);
  h.clock.advance(6000);
  assert.equal(h.triggers.length, 1);
  // Single-flight: turn still running.
  assert.deepEqual(h.co.offer(patEvt('wxid_b'), key), { status: 'passive', reason: 'in_flight' });
  h.release();
  await tick();
  // Cooldown: within 90s of the last trigger.
  h.clock.advance(30_000);
  assert.deepEqual(h.co.offer(patEvt('wxid_c'), key), { status: 'passive', reason: 'cooldown' });
  h.clock.advance(60_000);
  assert.equal(h.co.offer(patEvt('wxid_d'), key).status, 'buffered');
  h.clock.advance(6000);
  assert.equal(h.triggers.length, 2);
  h.release();
  await tick();
  // Up to 6 triggers per sliding hour.
  for (let i = 0; i < 6; i += 1) {
    h.clock.advance(91_000);
    h.co.offer(patEvt(`wxid_x${i}`), key);
    h.clock.advance(6000);
    h.release();
    await tick();
  }
  assert.equal(h.triggers.length, 6, 'cap allows exactly 6 triggers per 60 minutes');
  h.clock.advance(91_000);
  assert.deepEqual(h.co.offer(patEvt('wxid_y'), key), { status: 'passive', reason: 'window_cap' });
  assert.equal(h.passive.map(p => p.reason).join(','), 'in_flight,cooldown,window_cap,window_cap,window_cap');
  // Window slides: once the earliest triggers are older than 60 min, pats work again.
  h.clock.advance(60 * 60_000);
  assert.equal(h.co.offer(patEvt('wxid_z'), key).status, 'buffered');
});

test('private chat uses a 3s coalesce window and 15s cooldown', async () => {
  const h = harness();
  const key = 'wx_private:wxid_friend';
  const p = extra => patEvt('wxid_friend', { chatId: 'wxid_friend', isGroup: false, ...extra });
  h.co.offer(p(), key);
  h.clock.advance(1000);
  h.co.offer(p(), key);
  h.clock.advance(1999);
  assert.equal(h.triggers.length, 0);
  h.clock.advance(1);
  assert.equal(h.triggers.length, 1);
  assert.match(h.triggers[0].text, /连续拍了你 2 下/u);
  h.release();
  await tick();
  h.clock.advance(10_000);
  assert.equal(h.co.offer(p(), key).reason, 'cooldown');
  h.clock.advance(5_000);
  assert.equal(h.co.offer(p(), key).status, 'buffered');
});

test('pat of someone else and self pats never trigger', () => {
  const h = harness();
  const key = `wx_group:${GROUP}`;
  assert.equal(h.co.offer(patEvt('wxid_a', { pat: { fromUsername: 'wxid_a', pattedUsername: 'wxid_b', isPatSelf: false } }), key).status, 'passive');
  assert.equal(h.co.offer(patEvt('wxid_bot', { isSelf: true }), key).status, 'ignored');
  h.clock.advance(60_000);
  assert.equal(h.triggers.length, 0);
  assert.equal(h.passive.length, 1);
});

test('abort and close cancel pending pat timers', () => {
  const h = harness();
  h.co.offer(patEvt('wxid_a'), `wx_group:${GROUP}`);
  h.co.offer(patEvt('wxid_b', { chatId: 'other@chatroom' }), 'wx_group:other@chatroom');
  assert.equal(h.clock.pendingTimers(), 2);
  h.controller.abort();
  assert.equal(h.clock.pendingTimers(), 0);
  assert.equal(h.co.closed, true);
  h.clock.advance(60_000);
  assert.equal(h.triggers.length, 0);
  assert.equal(h.co.offer(patEvt('wxid_c'), `wx_group:${GROUP}`).status, 'closed');
});

test('maps are bounded to maxEntries', () => {
  const h = harness({ maxEntries: 4, groupCoalesceMs: 10 });
  for (let i = 0; i < 10; i += 1) {
    h.co.offer(patEvt('wxid_a', { chatId: `g${i}@chatroom` }), `wx_group:g${i}@chatroom`);
  }
  assert.equal(h.co.stats().buffered, 4);
  assert.equal(h.passive.filter(p => p.reason === 'capacity').length, 6);
  h.clock.advance(10);
  assert.ok(h.co.stats().cooldowns <= 4 && h.co.stats().windows <= 4);
});

test('adminTurn never grants admin ops for pat events, even from the owner', () => {
  const config = loadConfig({ WECHAT_BRIDGE_TOKEN: 't', WECHAT_ADMIN_WXIDS: OWNER });
  const ownerMsg = { chatId: OWNER, isGroup: false, senderId: OWNER, text: 'hi' };
  assert.equal(adminTurn(config, [ownerMsg], true), true, 'sanity: owner text is admin');
  assert.equal(adminTurn(config, [{ ...ownerMsg, pat: { isPatSelf: true } }], true), false);
  assert.equal(adminTurn(config, [{ ...ownerMsg, isPatTrigger: true }], true), false);
  assert.equal(adminTurn(config, [ownerMsg, { ...ownerMsg, isPatTrigger: true }], true), false);
  assert.equal(isPatEvent({ isPatTrigger: true }), true);
});

test('recordIncoming keeps a clean pat payload including patters (P2-13)', () => {
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 't' });
  const rec = client.recordIncoming(patEvt('wxid_a', {
    isPatTrigger: true,
    pat: { fromUsername: 'wxid_a', pattedUsername: 'wxid_bot', patSuffix: 'x', isPatSelf: true, coalescedCount: 3, patters: ['wxid_a', 'wxid_b'] },
  }));
  assert.deepEqual(rec.pat, { fromUsername: 'wxid_a', pattedUsername: 'wxid_bot', patSuffix: 'x', isPatSelf: true, coalescedCount: 3, patters: ['wxid_a', 'wxid_b'] });
  assert.equal(rec.isPatTrigger, true);
});

test('invalid limiter overrides fall back safely and never hang (P1-09)', () => {
  const h = harness({ maxEntries: -5, groupCoalesceMs: -1, groupWindowCap: 0, maxBufferedPerKey: NaN });
  const key = `wx_group:${GROUP}`;
  assert.equal(h.co.offer(patEvt('wxid_a'), key).status, 'buffered');
  h.clock.advance(PAT_DEFAULTS.groupCoalesceMs);
  assert.equal(h.triggers.length, 1);
});

test('active cooldown/window entries are not evicted by unrelated groups (P1-08)', async () => {
  const h = harness({ maxEntries: 2, groupCoalesceMs: 10, groupCooldownMs: 90_000, groupWindowCap: 6 });
  for (const g of ['g1', 'g2']) {
    h.co.offer(patEvt('wxid_a', { chatId: `${g}@chatroom` }), `wx_group:${g}@chatroom`);
  }
  h.clock.advance(10);
  h.release();
  await tick();
  assert.equal(h.triggers.length, 2);
  // A third group arrives while g1 and g2 still have active cooldown/window state: fail closed with capacity.
  h.co.offer(patEvt('wxid_a', { chatId: 'g3@chatroom' }), 'wx_group:g3@chatroom');
  h.clock.advance(10);
  assert.equal(h.triggers.length, 2);
  assert.ok(h.passive.some(p => p.reason === 'capacity'));
  // g1's cooldown must still be enforced (was not evicted).
  h.clock.advance(10_000);
  assert.equal(h.co.offer(patEvt('wxid_b', { chatId: 'g1@chatroom' }), 'wx_group:g1@chatroom').reason, 'cooldown');
});

test('counts and unique patters stay accurate past maxBufferedPerKey (P2-11)', () => {
  const h = harness({ maxBufferedPerKey: 2, groupCoalesceMs: 50 });
  const key = `wx_group:${GROUP}`;
  for (const s of ['a', 'b', 'c', 'd', 'e', 'f']) {
    h.co.offer(patEvt(`wxid_${s}`), key);
  }
  h.clock.advance(50);
  assert.equal(h.triggers.length, 1);
  assert.equal(h.triggers[0].pat.coalescedCount, 6);
  assert.match(h.triggers[0].text, /等6人 一起拍了你，共 6 下/u);
});

test('blocking a participant during coalescing removes their name, count and suffix only', () => {
  for (const blocked of ['first', 'last', 'overflow']) {
    const clock = fakeClock();
    const seen = [];
    const co = createPatCoalescer({ ...clock, limits: { maxBufferedPerKey: 2 },
      isAllowed: evt => evt.senderId !== blocked, onTrigger: evt => seen.push(evt) });
    for (const id of ['first', 'last', 'overflow']) {
      const evt = patEvt(id);
      if (id === blocked) evt.pat.patSuffix = 'hidden';
      co.offer(evt, GROUP);
    }
    clock.advance(10000);
    assert.equal(seen.length, 1);
    assert.ok(!seen[0].pat.patters.includes(blocked));
    assert.doesNotMatch(seen[0].text, /hidden/);
    assert.equal(seen[0].pat.coalescedCount, blocked === 'overflow' ? 2 : 1);
    co.close();
  }
});
