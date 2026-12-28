import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { codexCommand, routeCodexCommand, imageIntent, prepareImageTask, RemoteJobWatcher,
  spawnDirectAdminJob, spawnPrivateCodex, spawnApprovedGroupNeonJob } from '../src/job-watcher.mjs';

const name = '8000000000706_a1b2c3_photo.jpg';
const photo = { type: 'image' };
function fixture(age = 5000) {
  const current = { messageId: '2', timestamp: Date.now(), userId: 'A', sessionKey: 'group:1' };
  const previous = { ...current, messageId: '1', timestamp: current.timestamp - age, attachments: [photo] };
  return {
    current, recent: () => [previous], timestamp: m => m.timestamp,
    revoked: m => m.revoked, isImage: a => a.type === 'image', upload: async () => '/inbox/chat/' + name,
  };
}

test('self-portraits bind the built-in asset, retain model and requested pose, ignore incidental history', async () => {
  for (const input of ['让gpt画一下你', '/gpt画图 你自己', '让gpt画你', '让gpt画助手', '让gpt画助手',
    '/image 猫猫自己', '/image 你的自拍', '/image 自画像', '/image 画一张你在吃火锅']) {
    const command = codexCommand(input, true);
    for (const task of [command.task, command.groupTask]) {
      assert.equal(imageIntent(task).selfPortrait, true, input);
      const opts = fixture();
      const result = await prepareImageTask(task, opts);
      assert.equal(result.reference, 'assistant_self');
      assert.equal(result.source, opts.current);
      assert.match(result.task, /助手本人/);
      assert.equal(result.task.startsWith('model='), task.startsWith('model='));
      if (input.includes('火锅')) assert.match(result.task, /吃火锅/);
    }
  }
});

test('contextual natural draws reach agy without self-portrait substitution', () => {
  for (const text of ['你对🐏的印象图', '你觉得最美的风景', '你眼中的世界', '你喜欢的花',
    '你心目中的助手', '你认为最美的风景', '你想象中的城市']) {
    assert.equal(imageIntent('/image 画一张' + text).contextual, true);
    assert.equal(imageIntent('/image 画一张' + text).selfPortrait, false);
    assert.equal(codexCommand('让gpt画一张' + text, true), null);
  }
});

test('pose, outfit and edit subjects are distinct from addressing the bot or editing its previous image', () => {
  for (const prompt of ['你这个姿势的图片', '画一个你这个姿势的图片', '你摆这个姿势', '你同款姿势',
    '你穿这件衣服', '你在这个场景', '你模仿这张图', '你自己这个姿势', '助手这个姿势', '助手这个姿势',
    '画助手摆这个姿势', '你cos这套衣服', '把你画成这个姿势', '把助手画成这样', '用这张图的姿势画你',
    '照着这个姿势画助手', '按这张图画你自己', '这个姿势的你', '这个姿势的助手', '同款姿势的助手']) {
    assert.equal(imageIntent('/image ' + prompt).selfPortrait, true, prompt);
  }
  for (const prompt of ['请你画一只猫', '你能画一只猫吗', '你帮我把这张图改成水彩', '把你发的那张图改一下',
    '你刚才发的那张图', '你这次画只猫', '你生成一张猫的图片', '画芙宁娜这个姿势', '把这张图画成二次元', '画一个猫娘']) {
    assert.equal(imageIntent('/image ' + prompt).selfPortrait, false, prompt);
  }
});

test('natural owner pose request and group command retain identity first and the quoted pose second', async () => {
  const opts = { ...fixture(), hasQuote: true, quoted: [photo] };
  const cmd = routeCodexCommand(codexCommand('用gpt画一个你这个姿势的图片', true), true, () => opts);
  assert.equal(cmd.task, '/image 你这个姿势的图片');
  for (const task of [cmd.task, cmd.groupTask]) {
    const result = await prepareImageTask(task, opts);
    assert.deepEqual(result.references, ['assistant_self', name]);
    assert.equal('reference' in result, false);
    assert.equal(result.source, opts.current);
    assert.ok(result.task.startsWith(task.split('你')[0] + '请严格参考第1张附图画助手本人'));
    assert.match(result.task, /同时参考后续附图.*画面要求：你这个姿势的图片$/);
  }
});

test('only portraits allow two uploads, in attachment then quote order, and validate both', async () => {
  const opts = { ...fixture(), hasQuote: true, quoted: [photo] };
  const second = '8000000000707_e0371a_pose.png';
  const attached = { type: 'image' };
  opts.current.attachments = [attached];
  opts.upload = async item => item === attached ? name : second;
  const result = await prepareImageTask('/image 助手这个姿势', opts);
  assert.deepEqual(result.references, ['assistant_self', name, second]);
  assert.equal('reference' in result, false);
  assert.ok((await prepareImageTask('/image 水彩', opts)).error);
  assert.ok((await prepareImageTask('/image 你', { ...opts, quoted: [photo, photo] })).error);
  for (const bad of ['assistant_self', '/inbox/assistant_self', name + '\\evil', name + '\n', null]) {
    const upload = async item => item === attached ? name : bad;
    assert.ok((await prepareImageTask('/image 你', { ...opts, upload })).error);
  }
  let calls = 0;
  opts.upload = async () => { calls++; opts.current.revoked = true; return name; };
  assert.ok((await prepareImageTask('/image 你', opts)).error);
  assert.equal(calls, 1);
});

test('invalid uploads and recalls cannot substitute the built-in token or fall back to history', async () => {
  const opts = { ...fixture(), hasQuote: true, quoted: [photo] };
  assert.deepEqual(await prepareImageTask('/image 水彩', opts), { reference: name, source: opts.current });
  assert.ok((await prepareImageTask('/image 水彩', { ...opts, upload: async () => 'assistant_self' })).error);
  for (const upload of [async () => '/inbox/assistant_self', async () => '../no.jpg', async () => { opts.current.revoked = true; return name; }]) {
    assert.ok((await prepareImageTask('/image 你', { ...opts, upload })).error);
  }
  assert.ok((await prepareImageTask('/image 你', opts)).error);
});

test('all three CLI payloads omit the other reference field for multi, single and no image', async t => {
  const payloads = [];
  const mock = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.end = data => {
      payloads.push(JSON.parse(data));
      child.stdout.emit('data', Buffer.from('{"ok":true}'));
      child.emit('close', 0);
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const task = '/image 你';
  const ssh = { serviceDir: '/test', adminQqId: '8000000700' };
  const refs = ['assistant_self', name];
  for (const [reference, references, expected] of [[name, refs, { references: refs }],
    [name, [], { reference: name }], ['assistant_self', undefined, { reference: 'assistant_self' }], [undefined, undefined, {}]]) {
    await spawnDirectAdminJob(ssh, 'group:1', '8000000700', task, reference, references);
    await spawnPrivateCodex(ssh, 'private:1', task, '', reference, references);
    await spawnApprovedGroupNeonJob(ssh, { groupId: '1', task, reference, references });
    assert.equal(payloads.length, 3);
    for (const payload of payloads.splice(0)) {
      assert.deepEqual(Object.fromEntries(Object.entries(payload).filter(([k]) => /^references?$/.test(k))), expected);
    }
  }
});

test('edit verbs and style prompts select a unique image for five minutes, short standalone style for 30s', async () => {
  for (const text of ['让gpt画成水彩风', '让gpt改成二次元风格', '让gpt画一下这个', '/image 去背景',
    '/image 二次元化', '/image P一下', '/image 赛博朋克风', '/image 加个帽子', '/image 换成红色']) {
    const { task } = codexCommand(text, true);
    assert.equal(imageIntent(task).needsImage, true, text);
    assert.equal((await prepareImageTask(task, fixture(240000))).reference, name);
  }
  assert.equal((await prepareImageTask('/image 赛博朋克', fixture())).reference, name);
  assert.deepEqual(await prepareImageTask('/image 一只橘猫', fixture(60000)), {});
  assert.deepEqual(await prepareImageTask('/image 一只橘猫', fixture(5000)), {});
  assert.ok((await prepareImageTask('/image 改成水彩风', fixture(301000))).error);
});

test('recent inputs exclude stickers, revoked, future, cross-sender, cross-chat and ambiguous media', async () => {
  const opts = fixture();
  const [item] = opts.recent();
  for (const recent of [[{ ...item, userId: 'B' }], [{ ...item, sessionKey: 'group:2' }],
    [{ ...item, revoked: true }], [{ ...item, timestamp: Date.now() + 500 }],
    [{ ...item, attachments: [{ type: 'sticker' }] }], [item, { ...item, messageId: '3' }]]) {
    assert.ok((await prepareImageTask('/image 改成水彩风', { ...opts, recent: () => recent })).error);
  }
  assert.ok((await prepareImageTask('/image 这个', { ...opts, hasQuote: true })).error);
});

test('watcher never records delivery after a failed callback, even at retry exhaustion', async () => {
  const watcher = new RemoteJobWatcher({}, { onJobFinished: async () => false });
  watcher.maxDeliveryAttempts = 1;
  watcher._runRemotePollScript = async () => ({ finished: [{ job_id: 'job_failed' }] });
  let failed;
  watcher._markNotified = async ids => {
    failed = ids.filter(id => watcher.notifyFailed.has(id) && !watcher.deliveredLocally.has(id));
    return ids;
  };
  await watcher._pollOnce();
  watcher.stop();
  assert.deepEqual(failed, ['job_failed']);
});

test('owner natural character draws reach agy unless the uploader can bind a reference', async () => {
  const request = '让gpt画一张芙宁娜';
  const empty = { ...fixture(), recent: () => [] };
  const route = (text, options = empty, owner = true) =>
    routeCodexCommand(codexCommand(text, true), owner, () => options);
  assert.equal(route(request), null);
  assert.equal(route('让gpt画助手和芙宁娜'), null);
  assert.equal(route('让gpt画助手和芙宁娜', { ...empty, hasQuote: true, quoted: [photo] }), null);
  assert.equal((await prepareImageTask(route('/gpt画图 助手和芙宁娜').task, empty)).reference, 'assistant_self');
  assert.equal(route(request, fixture(31000)), null);
  assert.equal(route(request, { ...empty, hasQuote: true, quoted: [] }), null);
  assert.equal(route(request, empty, false).task, '/image 芙宁娜');
  assert.equal((await prepareImageTask(route('让gpt画一下你').task, empty)).reference, 'assistant_self');
  for (const text of ['/gpt画图 芙宁娜', '/image 芙宁娜', '/gpt-image 芙宁娜', '/codex 画芙宁娜', '/gpt 画芙宁娜']) {
    assert.equal(route(text).task, '/image 芙宁娜');
  }
  for (const opts of [fixture(), { ...empty, hasQuote: true, quoted: [photo] },
    { ...empty, current: { ...empty.current, attachments: [photo] } }]) {
    for (const text of [request, '让gpt按这张图画']) {
      const command = route(text, opts);
      assert.equal((await prepareImageTask(command.task, opts)).reference, name);
    }
  }
});
