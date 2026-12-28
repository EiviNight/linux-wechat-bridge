import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from '../src/store.mjs';
import { RollingMemoryCompactor } from '../src/summary.mjs';
import { buildBoundedGroupContext, mergeRecentWithArchive, MessageDeduper } from '../src/context.mjs';
import { archivePublicAttachments } from '../src/message-archive.mjs';
import dns from 'node:dns/promises';
import https from 'node:https';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { gzipSync } from 'node:zlib';
import { fetchUrlWithLimit, uploadBufferToRemoteInbox } from '../src/media.mjs';

test('dedupe scopes IDs to the chat without treating null IDs as duplicates', () => {
  const deduper = new MessageDeduper();
  assert.equal(deduper.hasOrAdd(12, 'group:1'), false);
  assert.equal(deduper.hasOrAdd('12', 'group:2'), false);
  assert.equal(deduper.hasOrAdd('12', 'group:1'), true);
  assert.equal(deduper.hasOrAdd(null, 'group:1'), false);
  assert.equal(deduper.hasOrAdd(null, 'group:1'), false);
});

test('archive media keeps safe locators, context uses the message ID, and recalled quotes lose attachments', () => {
  const attachments = archivePublicAttachments([
    { type: 'file', filename: 'film.mp4', localId: 2, svrId: '12', localPath: 'private', aeskey: 'x' },
    { type: 'video', filename: '../test.mp4' },
  ]);
  assert.deepEqual(attachments, [
    { type: 'file', filename: 'film.mp4', localId: 2, svrId: '12' }, { type: 'video' },
  ]);
  const sessionKey = 'wx_group:123';
  const merged = mergeRecentWithArchive([
    { sessionKey, timestamp: 200, messageId: 'later', quotedServerId: '9', quotedAttachment: attachments[0], quotedText: 'deleted' },
  ], [{ sessionKey, serverId: '13', timestamp: 100, attachments }], {
    isRecalledFn: item => item.serverId === '9',
  });
  assert.deepEqual(merged[0].attachments[0], { type: 'file', filename: 'film.mp4', svrId: '13' });
  assert.equal(merged[1].quotedText, '');
  assert.equal(merged[1].quotedAttachment, null);
});

test('reset clears both resume identifiers and stale usage but retains delivery receipts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(path.join(dir, 'sessions.json'));
  store.upsert('wx', { sessionId: 'old', lastInputTokens: 500, deliveredJobIds: ['j'] });
  assert.equal(store.listSummary()[0].hasConversation, true);
  store.clearConversation('wx');
  store.load();
  assert.equal(store.get('wx').sessionId, null);
  assert.equal(store.get('wx').lastInputTokens, null);
  assert.deepEqual(store.get('wx').deliveredJobIds, ['j']);
});

test('compactor attributes archived isSelf rows even when no selfId was persisted', async () => {
  let prompt;
  const compactor = new RollingMemoryCompactor({ apiKey: 'test', fetchImpl: async (_, options) => {
    prompt = JSON.parse(options.body).messages[1].content;
    return Response.json({ choices: [{ message: { content: '{"summary":"ok"}' } }] });
  } });
  await compactor.compact({ sessionKey: 'group:123', recentMessages: [
    { userId: '456', isSelf: true, nickname: 'self', text: 'hi' },
  ] });
  assert.match(prompt, /助手: hi/);
});

test('cancelled inbound upload cannot launch SSH', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(uploadBufferToRemoteInbox({}, Buffer.from('x'), 'test.jpg', 'wx', { signal }),
    { name: 'AbortError' });
});

test('media downloader pins validated addresses per redirect and bounds decoded bytes', async t => {
  const hosts = [];
  t.mock.method(dns, 'lookup', async host => {
    hosts.push(host);
    return [{ address: '203.0.113.25', family: 4 }];
  });
  let redirect = '/second';
  t.mock.method(https, 'get', (url, options, response) => {
    assert.equal(url.hostname, 'media.example');
    assert.equal(options.agent, false);
    options.lookup(url.hostname, { all: true }, (err, addresses) => {
      assert.ifError(err);
      assert.equal(addresses[0].address, '203.0.113.25');
    });
    const first = url.pathname === '/first';
    const stream = Readable.from([gzipSync('abcdef')], { objectMode: false });
    stream.statusCode = first ? 302 : 200;
    stream.headers = first ? { location: redirect } : { 'content-encoding': 'gzip' };
    response(stream);
    return new EventEmitter();
  });
  const result = await fetchUrlWithLimit('https://media.example/first', 6);
  assert.equal(result.buffer.toString(), 'abcdef');
  assert.deepEqual(hosts, ['media.example', 'media.example']);
  await assert.rejects(fetchUrlWithLimit('https://media.example/second', 5), /exceeds/);
  redirect = 'https://127.0.0.1/';
  await assert.rejects(fetchUrlWithLimit('https://media.example/first', 10), /Blocked/);
  await assert.rejects(fetchUrlWithLimit('https://media.example:22/', 10), /Blocked/);
  await assert.rejects(fetchUrlWithLimit('https://test0@example.invalid/', 10), /Blocked/);
});

test('context labels silent videos and respects its character limit even for one oversized row', () => {
  const row = { nickname: 'alice', attachments: [{ type: 'video' }, { type: 'file', filename: 'clip.mov' }] };
  assert.match(buildBoundedGroupContext([row]), /视频.*clip\.mov/);
  row.nickname = '🐱'.repeat(100);
  assert.equal(buildBoundedGroupContext([row], { maxChars: 0 }), '');
  const clipped = buildBoundedGroupContext([row], { maxChars: 72 });
  assert.ok(clipped.length > 0 && clipped.length <= 72 && clipped.isWellFormed());
});
