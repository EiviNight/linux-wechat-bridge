import test from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Writable } from 'node:stream';
import fs from 'node:fs';
import { VIDEO_NOTE, VIDEO_THUMB_NOTE, videoPreview } from '../src/video-preview.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { WeChatClient } from '../src/wechat-client.mjs';
import { MessageArchive } from '../src/message-archive.mjs';
import { beforeBatch, createBridge, queuedSelfReplies } from '../src/index.mjs';

const GROUP = '80000000704@chatroom';
const OWNER = 'wxid_demo_contact_1';
const USER_A = 'wxid_user_a';
const USER_B = 'wxid_user_b';
const BOT = 'wxid_demo_contact_2';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

async function makeMediaBridge(t, {
  runImpl, ingestRemoteChatTurn, enqueue = task => task(), shouldRolloverSession = () => false, summarize = async () => '',
  vault = null, failStickerDownload = false, stickerVaultEnabled = false, fetchOutboxFile,
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wx-media-lookback-'));
  const sampleImg = path.join(dir, 'sample.jpg');
  const sampleDoc = path.join(dir, 'notes.txt');
  await writeFile(sampleImg, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await writeFile(sampleDoc, 'hello');

  const config = loadConfig({
    // This fixture injects an AGY job watcher and media doubles. Its approval
    // identity is deliberately unavailable to mock and other text backends.
    BACKEND: 'agy', AGY_MODEL: 'mock', AGY_SSH_HOST: 'offline.invalid', AGY_SSH_USER: 'fixture', AGY_REMOTE_CWD: '/fixture',
    WECHAT_BRIDGE_TOKEN: 'secret',
    ADMIN_QQ_ID: '8000000700', WECHAT_ENABLE_TOOLS: 'true', WECHAT_SELF_NAMES: '助手,猫猫,gemini', WECHAT_ADMIN_WXIDS: OWNER,
    WECHAT_ALLOWED_GROUPS: GROUP,
    WECHAT_ALLOWED_PRIVATE: [OWNER, USER_A].join(','),
    HEARTFLOW_ENABLED: 'true',
    DEBOUNCE_MS: '60',
    GROUP_REPLY_COOLDOWN_SEC: '0',
    STICKER_VAULT_ENABLED: stickerVaultEnabled ? 'true' : 'false',
  });
  config.stickerCachePath = path.join(dir, 'stickers.json');
  config.sessionStorePath = path.join(dir, 'sessions.json');
  config.wechatBridgePort = 0;
  config.wechatBridgeHost = '127.0.0.1';

  const runs = [];
  const resolvedCalls = [];
  const stickerFetchCalls = [];
  const inboxBufferUploads = [];
  const uploadedBytes = [];
  const inboxFileUploads = [];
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
  const heartflow = {
    shouldReply: async () => ({ shouldReply: false, decisionKind: 'skip' }),
    getProactiveSendBlock: () => null,
    recordMessage: () => {},
    markActive: () => {},
    commitProactiveReply: () => {},
  };
  const spawns = [];
  const approved = [];
  const privateJobs = [];
  const archive = new MessageArchive({ filename: path.join(dir, 'message-archive.db') });
  let finish;
  class Watcher { constructor(opts) { finish = opts.onJobFinished; } watchSession() { return () => {}; } stop() {} }
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'secret' });
  client.sendText = async () => ({ ok: true });
  client.sendImage = async () => ({ ok: true });
  client.sendFile = async () => ({ ok: true });
  client.resolveMedia = async ({ svrId, kind, filename }) => {
    resolvedCalls.push({ svrId, kind, filename });
    if (kind === 'file') {
      return { ok: true, localPath: sampleDoc, filename: filename || `doc_${svrId}.txt` };
    }
    return { ok: true, localPath: sampleImg, filename: `img_${svrId}.jpg` };
  };

  const bridge = await createBridge({
    config, envPath: path.join(dir, '.env'), client,
    integrations: { remoteEnabled: true, mediaEnabled: true,
      store, queue: { close: async () => {} }, enqueue, heartflow, vault, ingestRemoteChatTurn,
      run: async args => {
        runs.push(args);
        if (runImpl) return runImpl(args, runs.length);
        return { text: '看见啦喵', sessionId: 'conv-media', usage: {} };
      },
      shouldRolloverSession,
      fetchRemoteMemoryContext: async () => '',
      summarize,
      split: text => String(text).split('|||').map(s => s.trim()).filter(Boolean),
      fetchOutboxFile: fetchOutboxFile ?? (async filename => ({ localPath: sampleImg, filename })),
      messageArchive: archive,
      spawnPrivateCodex: async (...args) => { privateJobs.push(args); return { job_id: 'job_private' }; },
      spawnApprovedGroupNeonJob: async (_ssh, job) => { approved.push(job); return { job_id: 'job_approved' }; },
      spawnDirectAdminJob: async (...args) => { spawns.push(args); return { job_id: 'job_test' }; },
      Watcher,
      fetchWeChatStickerBuffer: async meta => {
        stickerFetchCalls.push(meta);
        if (failStickerDownload) throw new Error('cdn 404');
        return { buffer: SAMPLE_PNG, contentType: 'image/png' };
      },
      uploadInboxBuffer: async (_buf, name) => {
        inboxBufferUploads.push(name);
        uploadedBytes.push(_buf);
        return { remotePath: `/inbox/8000000000706_abc123_${name}`, size: 4, uniqueName: name };
      },
      uploadInboxFile: async (_local, name) => {
        inboxFileUploads.push(name);
        return { remotePath: `/inbox/${name}`, size: 4, uniqueName: name };
      },
      sshConfig: {},
    },
  });
  t.after(async () => {
    await bridge.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  await bridge.start();
  const port = bridge.server.address().port;
  const post = body => fetch(`http://127.0.0.1:${port}/inbound`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const tool = async (action, args = {}, token = 'secret') => fetch('http://127.0.0.1:' + port + '/internal/tool', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ session_key: 'wx_group:' + GROUP, action, args }),
  });
  return { tool, dir, uploadedBytes, approved, privateJobs, spawns, finish, sessions, archive, runs, resolvedCalls, stickerFetchCalls, inboxBufferUploads, inboxFileUploads, post, client, heartflow };
}

let seq = 0;
const groupMsg = (sender, text, extra = {}) => ({
  messageId: `${GROUP}:${++seq}`,
  serverId: String(800000 + seq),
  chatId: GROUP,
  chatName: '测试群',
  senderId: sender,
  senderName: sender,
  selfId: BOT,
  isGroup: true,
  isSelf: false,
  isAtSelf: false,
  text,
  timestamp: Date.now(),
  attachments: [],
  ...extra,
});

test('image followed by bare @bot attaches image immediately without quoting, and is not re-attached on later unrelated text', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900001',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900001', localId: 11 }],
  }));
  await sleep(30);

  await post(groupMsg(USER_A, '@助手\u2005', {
    isAtSelf: true,
    timestamp: t0 + 2000,
  }));
  await sleep(250);

  assert.equal(runs.length, 1, 'should reply immediately without waiting 8s followup timer');
  assert.equal(resolvedCalls.length, 1, 'should resolve recent image 900001');
  assert.equal(resolvedCalls[0].svrId, '900001');
  assert.match(runs[0].prompt, /img_900001\.jpg/);

  await post(groupMsg(USER_A, '@助手 今晚吃啥', {
    isAtSelf: true,
    timestamp: t0 + 15000,
  }));
  await sleep(250);

  assert.equal(runs.length, 2);
  assert.equal(resolvedCalls.length, 1, 'consumed image must not be auto-attached again');
  assert.doesNotMatch(runs[1].prompt, /img_900001\.jpg/);
});

test('back-to-back image burst attaches all contiguous images and does not leak earlier image to next turn', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  // Two distinct svrIds sharing localId=77 also verifies svrId takes precedence over localId
  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900101',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900101', localId: 77 }],
  }));
  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900102',
    timestamp: t0 + 2000,
    attachments: [{ type: 'image', svrId: '900102', localId: 77 }],
  }));
  await sleep(30);
  await post(groupMsg(USER_A, '@助手 对比一下', {
    isAtSelf: true,
    timestamp: t0 + 4000,
  }));
  await sleep(250);

  assert.equal(runs.length, 1);
  assert.deepEqual(resolvedCalls.map(c => c.svrId), ['900101', '900102']);
  assert.match(runs[0].prompt, /img_900101\.jpg/);
  assert.match(runs[0].prompt, /img_900102\.jpg/);

  await post(groupMsg(USER_A, '@助手 晚安', {
    isAtSelf: true,
    timestamp: t0 + 20000,
  }));
  await sleep(250);

  assert.equal(runs.length, 2);
  assert.equal(resolvedCalls.length, 2, 'neither burst image should leak into later unrelated turn');
});

test('failed model turn does not prematurely consume image so retry still sees it', async t => {
  let attempts = 0;
  const { runs, resolvedCalls, post } = await makeMediaBridge(t, {
    runImpl: async () => {
      attempts++;
      if (attempts === 1) throw new Error('transient model error');
      return { text: '第二次看见啦', sessionId: 'conv-retry', usage: {} };
    },
  });
  const t0 = Date.now();

  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900201',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900201', localId: 21 }],
  }));
  await sleep(30);
  await post(groupMsg(USER_A, '@助手\u2005', {
    isAtSelf: true,
    timestamp: t0 + 2000,
  }));
  await sleep(250);
  assert.equal(runs.length, 1);
  assert.equal(resolvedCalls.length, 1);

  // User retries after transient failure -> image must still be eligible!
  await post(groupMsg(USER_A, '@助手\u2005', {
    isAtSelf: true,
    timestamp: t0 + 5000,
  }));
  await sleep(250);
  assert.equal(runs.length, 2);
  assert.equal(resolvedCalls.length, 2, 'image must remain eligible after failed turn');
  assert.match(runs[1].prompt, /img_900201\.jpg/);
});

test('owner image followed by @bot in group executes as admin turn with owner image only', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  await post(groupMsg(USER_B, '[图片]', {
    serverId: '900002',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900002', localId: 12 }],
  }));
  await sleep(30);
  await post(groupMsg(OWNER, '@助手 查状态', {
    isAtSelf: true,
    timestamp: t0 + 2000,
  }));
  await sleep(250);

  assert.equal(runs.length, 1);
  assert.equal(runs[0].allowAdminOps, true, 'owner group @ must execute with allowAdminOps=true');
  assert.deepEqual(runs[0].context, [], 'admin group turn context must stay isolated/empty');
  assert.equal(resolvedCalls.length, 0, 'admin turn must never auto-attach third-party image');

  await post(groupMsg(OWNER, '[图片]', {
    serverId: '900003',
    timestamp: t0 + 5000,
    attachments: [{ type: 'image', svrId: '900003', localId: 13 }],
  }));
  await sleep(30);
  await post(groupMsg(OWNER, '@助手\u2005', {
    isAtSelf: true,
    timestamp: t0 + 7000,
  }));
  await sleep(250);

  assert.equal(runs.length, 2);
  assert.equal(runs[1].allowAdminOps, true, 'owner image + bare @ must stay allowAdminOps=true');
  assert.deepEqual(runs[1].context, [], 'admin group turn context must stay isolated/empty');
  assert.equal(resolvedCalls.length, 1);
  assert.equal(resolvedCalls[0].svrId, '900003');
  assert.match(runs[1].prompt, /img_900003\.jpg/);
});

test('sticker followed by @bot comment triggers zero media resolves, sticker fetches, or inbox uploads', async t => {
  const { runs, resolvedCalls, stickerFetchCalls, inboxBufferUploads, inboxFileUploads, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  await post(groupMsg(USER_A, '[表情包]', {
    serverId: '900004',
    timestamp: t0,
    attachments: [{ type: 'sticker', svrId: '900004', md5: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
  }));
  await sleep(30);
  await post(groupMsg(USER_A, '@助手 哈哈哈', {
    isAtSelf: true,
    timestamp: t0 + 2000,
  }));
  await sleep(250);

  assert.equal(runs.length, 1);
  assert.equal(resolvedCalls.length, 0, 'auto lookback must never call resolveMedia for stickers');
  assert.equal(stickerFetchCalls.length, 0, 'auto lookback must never fetch sticker bytes');
  assert.equal(inboxBufferUploads.length, 0, 'auto lookback must never upload sticker buffer');
  assert.equal(inboxFileUploads.length, 0, 'auto lookback must never upload sticker file');
});

test('@bot natural question followed shortly by image merges both into one turn without quoting', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  await post(groupMsg(USER_A, '@助手\u2005猫，给我估一下这个包多少钱', {
    isAtSelf: true,
    timestamp: t0,
  }));
  await sleep(25);
  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900301',
    timestamp: t0 + 4000,
    attachments: [{ type: 'image', svrId: '900301', localId: 31 }],
  }));
  await sleep(250);

  assert.equal(runs.length, 1, 'question and follow-up image must coalesce into one turn');
  assert.equal(resolvedCalls.length, 1);
  assert.equal(resolvedCalls[0].svrId, '900301');
  assert.match(runs[0].prompt, /img_900301\.jpg/);
  assert.match(runs[0].prompt, /估一下这个包多少钱/);
});

test('a previous image cannot short-circuit the wait for a new price question', async t => {
  const { post, runs, resolvedCalls } = await makeMediaBridge(t);
  await post(groupMsg(USER_A, '[图片]', { attachments: [{ type: 'image', svrId: '81001' }] }));
  await sleep(125);
  await post(groupMsg(USER_A, '@助手 这个包多少钱', { isAtSelf: true }));
  await sleep(20);
  assert.equal(runs.length, 0);
  await post(groupMsg(USER_A, '[图片]', { attachments: [{ type: 'image', svrId: '81002' }] }));
  await sleep(250);
  assert.equal(runs.length, 1);
  assert.deepEqual(resolvedCalls.map(row => row.svrId), ['81002']);
});

test('empty locators never reach the driver and filename alone only identifies files', async t => {
  const { mediaLocator } = await import('../src/index.mjs');
  assert.equal(mediaLocator({ svrId: ' ', localId: -1, filename: 'x.jpg' }, 'image'), null);
  assert.equal(mediaLocator({ svrId: '0', localId: 0, filename: '../x' }, 'file'), null);
  assert.equal(mediaLocator({ filename: 'x.txt' }, 'file').filename, 'x.txt');
  assert.equal(mediaLocator({ localId: '13' }, 'image').localId, 13);
  const { post, runs, resolvedCalls } = await makeMediaBridge(t);
  await post(groupMsg(USER_A, '@助手 看图', {
    isAtSelf: true, attachments: [{ type: 'image', svrId: '', localId: 0 }],
  }));
  await sleep(220);
  assert.equal(runs.length, 1);
  assert.equal(resolvedCalls.length, 0);
  assert.match(runs[0].prompt, /"sourceTag":"M1","speaker":"群友".*图片缺少定位/);
});

test('skip and dry-run leave auto media eligible until the first real delivery', async t => {
  let attempt = 0, commits = 0;
  const { post, runs, resolvedCalls, client, heartflow } = await makeMediaBridge(t, {
    runImpl: async () => ({ text: ++attempt === 1 ? '[SKIP]。' : '看见啦', sessionId: 'retry', usage: {} }),
  });
  heartflow.markActive = () => { commits++; };
  client.sendText = async () => ({ ok: true, dryRun: attempt === 2 });
  await post(groupMsg(USER_A, '[图片]', { attachments: [{ type: 'image', svrId: '82001' }] }));
  await sleep(110);
  for (let i = 1; i <= 4; i++) {
    await post(groupMsg(USER_A, '@助手 ', { isAtSelf: true }));
    await sleep(150);
    assert.equal(runs.length, i);
    assert.equal(resolvedCalls.length, Math.min(i, 3));
    assert.equal(commits, Math.max(0, i - 2));
  }
});

test('owner quoting bot draw offer attaches the anchored group image (ignoring newer unrelated image)', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t, {
    runImpl: (_args, idx) => {
      if (idx === 1) {
        return { text: '要是想让猫猫用香蕉画笔给你们再画个新宇宙版本，得找助手批一下才行喵~', sessionId: 'conv-1', usage: {} };
      }
      return { text: '这就画喵', sessionId: 'conv-admin', usage: {} };
    },
  });
  const t0 = Date.now() - 200_000;

  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900401',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900401', localId: 41 }],
  }));
  await sleep(25);
  await post(groupMsg(USER_A, '@助手 我要看神秘三人组', {
    isAtSelf: true,
    timestamp: t0 + 1000,
    quotedServerId: '900401',
    quotedSenderId: USER_A,
    quotedText: '(图片)',
    quotedAttachment: { type: 'image', svrId: '900401', localId: 41 },
  }));
  await sleep(250);
  assert.equal(runs.length, 1);
  const botOfferTs = Date.now() - 100_000;

  // Unrelated newer image posted by USER_B after the bot offer
  await post(groupMsg(USER_B, '[图片]', {
    serverId: '900402',
    timestamp: botOfferTs + 50_000,
    attachments: [{ type: 'image', svrId: '900402', localId: 42 }],
  }));
  await sleep(25);

  // Owner quotes the bot's text offer and approves drawing
  await post(groupMsg(OWNER, '画吧画吧', {
    isAtSelf: true,
    isQuoteOfSelf: true,
    quotedServerId: '8000000000000000708',
    quotedSenderId: BOT,
    quotedSenderName: '助手',
    quotedTimestamp: botOfferTs,
    quotedText: '要是想让猫猫用香蕉画笔给你们再画个新宇宙版本，得找助手批一下才行喵~',
    timestamp: Date.now(),
  }));
  await sleep(250);

  assert.equal(runs.length, 2);
  assert.equal(runs[1].allowAdminOps, true);
  assert.equal(resolvedCalls.length, 2);
  assert.equal(resolvedCalls[1].svrId, '900401', 'must pick anchored image 900401, not newer unrelated 900402');
  assert.match(runs[1].prompt, /img_900401\.jpg/);
  assert.doesNotMatch(runs[1].prompt, /img_900402\.jpg/);
});

test('owner ordinary non-image group @ still does not pull in another member image', async t => {
  const { runs, resolvedCalls, post } = await makeMediaBridge(t);
  const t0 = Date.now();

  await post(groupMsg(USER_A, '[图片]', {
    serverId: '900405',
    timestamp: t0,
    attachments: [{ type: 'image', svrId: '900405', localId: 45 }],
  }));
  await sleep(25);
  await post(groupMsg(OWNER, '@助手 今天吃啥', {
    isAtSelf: true,
    timestamp: t0 + 2000,
  }));
  await sleep(250);

  assert.equal(runs.length, 1);
  assert.equal(runs[0].allowAdminOps, true);
  assert.equal(resolvedCalls.length, 0, 'ordinary admin turn must not pull another member image');
});

test('quoting bot own sticker falls back to verified local archive when CDN download fails', async t => {
  let stickerPath = '';
  const vault = {
    findBestSticker: async () => ({
      filePath: stickerPath,
      item: { id: 'cc1a346ff702d149d8980bcc', description: '卡通笑脸表情' },
    }),
  };
  const { dir, runs, inboxBufferUploads, post } = await makeMediaBridge(t, {
    vault,
    failStickerDownload: true,
    stickerVaultEnabled: true,
    runImpl: (_args, idx) => {
      if (idx === 1) return { text: '哈哈 [STICKER:笑脸]', sessionId: 'conv-st', usage: {} };
      return { text: '这是偷来的笑脸猫表情喵', sessionId: 'conv-st', usage: {} };
    },
  });
  stickerPath = path.join(dir, 'bot-sticker.png');
  await writeFile(stickerPath, SAMPLE_PNG);

  const t0 = Date.now();
  await post(groupMsg(USER_A, '@助手 笑一个', { isAtSelf: true, timestamp: t0 }));
  await sleep(250);
  assert.equal(runs.length, 1);

  await post(groupMsg(USER_A, '你哪学的这个表情', {
    isAtSelf: true,
    isQuoteOfSelf: true,
    quotedServerId: '8000000000000000709',
    quotedSenderId: BOT,
    quotedSenderName: '助手',
    quotedText: '[表情包]',
    quotedTimestamp: Date.now(),
    quotedAttachment: {
      type: 'sticker',
      svrId: '8000000000000000709',
      md5: '11111111111111111111111111111111',
      cdnUrl: 'https://fail.example/sticker',
    },
    timestamp: Date.now() + 1000,
  }));
  await sleep(250);

  assert.equal(runs.length, 2);
  assert.equal(inboxBufferUploads.length, 1, 'must upload verified local archived bot sticker to inbox');
  assert.match(runs[1].prompt, /sticker-.*\.png/);
  assert.doesNotMatch(runs[1].prompt, /暂时无法查看/);
});

const jobKey = 'wx_group:' + GROUP;
const imageJob = {
  job_id: 'job_8000000000706_5d97bba6', status: 'done', session_key: jobKey,
  target_type: 'group', target_id: GROUP, approved_by_qq: '8000000700', chat_name: '测试群',
  model: 'gpt-6-3-astra', allow_tools: false, codex_result: 'image',
  codex_image: '1b3e92_codex.jpg', response: '[ATTACH_IMG:1b3e92_codex.jpg]',
};

// Image jobs always use the restricted group route, including admin requests.
async function ownerImageJob(approved, spawns) {
  const job = await waitForSpawn(approved);
  assert.equal(spawns.length, 0);
  assert.equal(job.groupId, GROUP);
  assert.equal(job.requesterQq, OWNER);
  assert.equal(job.approvedByQq, undefined);
  return job;
}

async function waitForSpawn(spawns) {
  for (let i = 0; i < 100 && !spawns.length; i++) await sleep(20);
  assert.equal(spawns.length, 1);
  return spawns[0];
}

test('owner group self portrait uses the restricted image job with rewritten task and built-in token', async t => {
  const { post, spawns, approved } = await makeMediaBridge(t);
  await post(groupMsg(OWNER, '@助手 让gpt画一下你', { isAtSelf: true }));
  const spawn = await ownerImageJob(approved, spawns);
  assert.match(spawn.task, /^model=gpt-6-3-astra \| \/image .*助手本人/);
  assert.equal(spawn.reference, 'assistant_self');
});

for (const prompt of ['让gpt按这张图画', '让gpt画成水彩风', '让gpt改成二次元风格', '/gpt画图 赛博朋克', '让gpt画一下这个']) {
  test('separate WeChat photo and command bind the same sender image for ' + prompt, async t => {
    const { post, resolvedCalls, spawns, approved } = await makeMediaBridge(t);
    for (const [sender, id] of [[OWNER, '909101'], [USER_B, '909102']]) {
      await post(groupMsg(sender, '[图片]', { serverId: id, attachments: [{ type: 'image', svrId: id }] }));
    }
    await post(groupMsg(OWNER, '@助手 ' + prompt, { isAtSelf: true }));
    const spawn = await ownerImageJob(approved, spawns);
    assert.equal(spawn.reference, '8000000000706_abc123_img_909101.jpg');
    assert.equal(resolvedCalls.at(-1).svrId, '909101');
  });
}

test('archive-only quoted image resolves by chat and server ID outside recent history', async t => {
  const { post, spawns, archive, resolvedCalls, approved } = await makeMediaBridge(t);
  archive.record({ sessionKey: jobKey, messageId: 'old', serverId: '906001', userId: OWNER,
    timestamp: Date.now() - 3600000, text: '[图片]', attachments: [{ type: 'image' }] });
  for (let i = 0; i < 120; i++) {
    archive.record({ sessionKey: jobKey, messageId: 'later' + i, userId: USER_B, text: 'hi', timestamp: Date.now() - 5000 + i });
  }
  await post(groupMsg(OWNER, '@助手 /gpt画图 改成水彩风', { isAtSelf: true, quotedServerId: '906001' }));
  assert.equal((await ownerImageJob(approved, spawns)).reference, '8000000000706_abc123_img_906001.jpg');
  assert.equal(resolvedCalls[0].svrId, '906001');
});

test('reply stages the first three attachments before text and sends successes in order', async t => {
  const downloads = [], sent = [];
  const first = Promise.withResolvers();
  const { post, client, dir } = await makeMediaBridge(t, {
    runImpl: () => ({ text: '画好啦 [ATTACH_IMG:fish.jpg][ATTACH_FILE:lost.txt][ATTACH_FILE:notes.txt][ATTACH_IMG:extra.jpg]' }),
    fetchOutboxFile: async (ref, key) => {
      downloads.push([ref, key]);
      if (ref === 'fish.jpg') await first.promise;
      if (ref === 'lost.txt') throw new Error('missing');
      return { localPath: path.join(dir, ref === 'fish.jpg' ? 'sample.jpg' : ref), filename: ref };
    },
  });
  client.sendText = async ({ text }) => { sent.push(text); return { ok: true }; };
  client.sendImage = async ({ imagePath }) => { sent.push(imagePath); return { ok: true, confirmedInDb: true }; };
  client.sendFile = async ({ filePath }) => { sent.push(filePath); return { ok: true, confirmedInDb: true }; };
  await post(groupMsg(OWNER, '@助手 给我结果', { isAtSelf: true }));
  try {
    await t.waitFor(() => assert.equal(downloads.length, 3));
    assert.deepEqual(sent, []);
  } finally {
    first.resolve();
  }
  await t.waitFor(() => assert.equal(sent.length, 4));
  assert.deepEqual(downloads, ['fish.jpg', 'lost.txt', 'notes.txt'].map(name => [name, jobKey]));
  assert.deepEqual(sent.slice(0, 3), ['画好啦', path.join(dir, 'sample.jpg'), path.join(dir, 'notes.txt')]);
  assert.match(sent[3], /文件没送出去/);
});

test('recall during outbox staging suppresses text, media and failure notices', async t => {
  const download = Promise.withResolvers();
  let signal;
  const { post, client } = await makeMediaBridge(t, {
    runImpl: () => ({ text: '画好啦 [ATTACH_IMG:fish.jpg]' }),
    fetchOutboxFile: (_ref, _key, opts) => { signal = opts.signal; return download.promise; },
  });
  const sent = [];
  client.sendText = client.sendImage = async request => { sent.push(request); return { ok: true, confirmedInDb: true }; };
  const msg = groupMsg(OWNER, '@助手 给我结果', { isAtSelf: true });
  await post(msg);
  try {
    await t.waitFor(() => assert.ok(signal));
    await post(groupMsg(OWNER, '撤回了一条消息', { eventType: 'revoke', revokedServerId: msg.serverId }));
    await t.waitFor(() => assert.ok(signal.aborted));
  } finally {
    download.resolve({ localPath: 'fish.jpg' });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, []);
});

test('workspace job stages all verified files before its caption and continues after a download failure', async t => {
  const events = [];
  const { finish, client, dir, sessions } = await makeMediaBridge(t, {
    fetchOutboxFile: async ref => {
      await new Promise(resolve => setImmediate(resolve));
      events.push(ref);
      if (ref === '123456_missing.txt') throw new Error('missing');
      return { localPath: path.join(dir, 'notes.txt'), filename: ref };
    },
  });
  client.sendText = async ({ text }) => { events.push(text); return { ok: true }; };
  client.sendFile = async () => { events.push('file'); return { ok: true, confirmedInDb: true }; };
  const files = ['123456_missing.txt', '123456_a.txt', '123456_b.txt', '123456_c.txt'];
  assert.equal(await finish({ ...imageJob, codex_result: 'workspace', response: '完成', codex_files: files }), false);
  assert.deepEqual(events.slice(0, 8), [...files, '完成', 'file', 'file', 'file']);
  assert.match(events[8], /文件没送出去/);
  assert.ok(!sessions.get(jobKey)?.deliveredWechatJobIds?.length);
});

test('unconfirmed then busy image retries exactly twice, archives verified media once and acknowledges once', async t => {
  const { finish, client, sessions, archive } = await makeMediaBridge(t);
  let attempts = 0;
  client.sendImage = async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('paste lost'), { code: 'send_unconfirmed' });
    if (attempts === 2) throw Object.assign(new Error('busy'), { busy: true });
    return { ok: true, confirmedInDb: true, serverId: '910001', localId: 42 };
  };
  assert.equal(await finish(imageJob), true);
  assert.equal(await finish(imageJob), true);
  assert.equal(attempts, 3);
  assert.deepEqual(sessions.get(jobKey).deliveredWechatJobIds, [imageJob.job_id]);
  const row = archive.getByServerId(jobKey, '910001');
  assert.equal(row.text, '[图片:1b3e92_codex.jpg]');
  assert.equal(row.isSelf, true);
  assert.match(row.attachments.find(a => a.archiveLocal).sha256, /^[a-f0-9]{64}$/);
  assert.equal(client.getRecent(jobKey, 10).filter(m => m.serverId === '910001').length, 1);
});

test('permanent failure, simulated delivery and exhausted unconfirmed receipts never acknowledge a job', async t => {
  const { finish, client, sessions, archive } = await makeMediaBridge(t);
  const notices = [];
  client.sendText = async ({ text }) => { notices.push(text); return { ok: true }; };
  client.sendImage = async () => { throw new Error('invalid_request'); };
  assert.equal(await finish(imageJob), false);
  assert.match(notices.at(-1), /没送出去/);
  client.sendImage = async () => ({ ok: true, dryRun: true });
  assert.equal(await finish(imageJob), false);
  let attempts = 0;
  client.sendImage = async () => {
    attempts++;
    return attempts === 1 ? { ok: true } : { ok: true, confirmedInDb: false, serverId: '910002' };
  };
  assert.equal(await finish(imageJob), false);
  assert.equal(attempts, 3);
  assert.ok(!sessions.get(jobKey)?.deliveredWechatJobIds?.length);
  assert.ok(!archive.getByServerId(jobKey, '910002'));
});

test('a confirmed file is archived but a subsequent failed part prevents job acknowledgement', async t => {
  const { finish, client, sessions, archive } = await makeMediaBridge(t);
  client.sendFile = async () => ({ ok: true, confirmedInDb: true, serverId: '910003' });
  client.sendImage = async () => ({ ok: false, code: 'invalid_request' });
  const job = { ...imageJob, codex_result: 'workspace', response: '完成', codex_image: null,
    codex_files: [{ kind: 'file', name: '123456_report.txt' }, { kind: 'image', name: 'abcdef_chart.jpg' }] };
  assert.equal(await finish(job), false);
  assert.ok(!sessions.get(jobKey)?.deliveredWechatJobIds?.length);
  const row = archive.getByServerId(jobKey, '910003');
  assert.equal(row.text, '[文件:123456_report.txt]');
  assert.equal(row.attachments[0].name, '123456_report.txt');
});

test('WeChatClient propagates transient media failures without nested retries', async () => {
  for (const [status, code] of [[503, 'send_unconfirmed'], [503, 'sender_busy'], [504, 'sender_timeout'], [429, 'rate_limited']]) {
    let attempts = 0;
    const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'secret', fetchImpl: async () => {
      attempts++;
      return new Response(JSON.stringify({ ok: false, code }), { status });
    } });
    await assert.rejects(client.sendImage({ chatId: OWNER, chatName: 'Owner', imagePath: '/tmp/image.png' }),
      error => error.retryable && error.code === code);
    assert.equal(attempts, 1);
  }
});

test('quoted pose stays paired with the configured assistant for owner, private and public group jobs', async t => {
  const { post, client, spawns, privateJobs, approved } = await makeMediaBridge(t);
  const quote = { isAtSelf: true, quotedServerId: '900401', quotedAttachment: { type: 'image', svrId: '900401' } };
  const refs = ['assistant_self', '8000000000706_abc123_img_900401.jpg'];
  await post(groupMsg(OWNER, '@助手 用gpt画一个你这个姿势的图片', quote));
  const direct = await ownerImageJob(approved, spawns);
  approved.shift();
  assert.match(direct.task, /第1张附图画助手本人.*画面要求：你这个姿势的图片$/);
  assert.deepEqual([direct.reference, direct.references], [undefined, refs]);

  await post(groupMsg(USER_A, '/gpt画图 你同款姿势', {
    ...quote, isGroup: false, chatId: USER_A, chatName: 'User A',
  }));
  assert.deepEqual((await waitForSpawn(privateJobs)).slice(4), [undefined, refs]);
  const notices = [];
  client.sendText = async ({ text }) => { notices.push(text); return { ok: true }; };
  await post(groupMsg(USER_A, '@助手 /画图 你这个姿势', quote));
  const job = await waitForSpawn(approved);
  assert.equal(job.approvedByQq, undefined);
  assert.ok(!notices.some(s => /审批/.test(s)));
  assert.equal(job.requesterQq, USER_A);
  assert.deepEqual(job.references, refs);
  assert.equal('reference' in job, false);
  assert.match(job.task, /^model=gpt-6-3-astra \| \/image .*助手本人.*画面要求：你这个姿势$/);
});

test('ordinary group self-portrait starts without approval and preserves normalized reference', async t => {
  const { post, client, spawns, approved } = await makeMediaBridge(t);
  const notices = [];
  client.sendText = async ({ text }) => { notices.push(text); return { ok: true }; };
  await post(groupMsg(USER_A, '@助手 /gpt画图 你自己', { isAtSelf: true }));
  const job = await waitForSpawn(approved);
  assert.equal(job.approvedByQq, undefined);
  assert.ok(!notices.some(s => /审批/.test(s)));
  assert.equal(job.requesterQq, USER_A);
  assert.equal(job.reference, 'assistant_self');
  assert.match(job.task, /助手本人/);
  assert.equal(spawns.length, 0);
});

test('ordinary private self portrait uses the private job binding without admin privileges', async t => {
  const { post, spawns, privateJobs } = await makeMediaBridge(t);
  await post(groupMsg(USER_A, '/gpt画图 你自己', { isGroup: false, chatId: USER_A, chatName: 'User A' }));
  const job = await waitForSpawn(privateJobs);
  assert.equal(spawns.length, 0);
  assert.equal(job[1], 'wx_private:' + USER_A);
  assert.match(job[2], /^\/image .*助手本人/);
  assert.equal(job[4], 'assistant_self');
});

test('WeChat delivery saves preceding owner image and quoted sticker, and hashes a quoted archive image', async t => {
  const saved = [], removed = [];
  const vault = {
    stealSticker: opts => { saved.push(opts); return { ok: true, item: { id: 'test' } }; },
    deleteByHash: sha256 => { removed.push(sha256); return { ok: true, alreadyAbsent: true, blocked: true, sha256 }; },
  };
  const actions = ['sticker add 可爱 猫猫', 'savesticker 笑脸 猫猫', 'sticker del quoted'];
  const { post, archive, dir, runs } = await makeMediaBridge(t, {
    vault, runImpl: (_, i) => ({ text: `收到啦 [CTRL:${actions[i - 1]}]`, usage: {} }),
  });
  const image = Buffer.concat([SAMPLE_PNG, Buffer.alloc(128)]);
  await writeFile(path.join(dir, 'sample.jpg'), image);
  await post(groupMsg(OWNER, '[图片]', { serverId: '940001', attachments: [{ type: 'image', svrId: '940001' }] }));
  await post(groupMsg(OWNER, '@助手 存一下这个表情', { isAtSelf: true }));
  await sleep(300);
  assert.deepEqual(saved[0]?.buffer, image);
  assert.equal(saved[0].userTags, '可爱 猫猫');
  assert.ok(saved[0].force && saved[0].pinned);
  await post(groupMsg(OWNER, '@助手 添加表情', {
    isAtSelf: true, quotedServerId: '940002', quotedAttachment: {
      type: 'sticker', svrId: '940002', md5: 'a'.repeat(32), cdnUrl: 'https://example.test/sticker',
    },
  }));
  await sleep(250);
  assert.deepEqual(saved[1]?.buffer, SAMPLE_PNG);
  assert.equal(saved[1].userTags, '笑脸 猫猫');
  archive.record({ sessionKey: `wx_group:${GROUP}`, messageId: 'older', serverId: '940003', userId: OWNER,
    text: '[图片]', timestamp: Date.now() - 10000, attachments: [{ type: 'image' }] });
  await post(groupMsg(OWNER, '@助手 这个以后别发了', { isAtSelf: true, quotedServerId: '940003' }));
  await sleep(250);
  assert.equal(runs.length, 3);
  assert.deepEqual(removed, [createHash('sha256').update(image).digest('hex')]);
});

test('WeChat admin context includes archived IDs and failed delete replaces optimistic text', async t => {
  const ids = [], sent = [];
  const vault = { deleteItem: id => { ids.push(id); return { ok: false }; } };
  const { client, post, runs, archive } = await makeMediaBridge(t, {
    vault, runImpl: () => ({ text: '好哒删掉啦喵 [CTRL:sticker del last]', usage: {} }),
  });
  client.sendText = async ({ text }) => { sent.push(text); return { ok: true }; };
  for (const [i, id] of ['a'.repeat(12), 'b'.repeat(12)].entries()) {
    archive.record({ sessionKey: `wx_group:${GROUP}`, messageId: 'old' + i, serverId: '95000' + i, userId: BOT,
      isSelf: true, timestamp: Date.now() - 10000 + i, text: `[表情包 id=${id} 描述:香蕉猫]` });
  }
  await post(groupMsg(OWNER, '@助手 删了这个表情', { isAtSelf: true, quotedServerId: '950000' }));
  await sleep(300);
  assert.match(runs[0].prompt, /最近发送表情ID: b{12}/);
  assert.match(runs[0].prompt, /id=a{12}/);
  assert.deepEqual(ids, ['a'.repeat(12)]);
  assert.match(sent.join(''), /删除失败/);
  assert.doesNotMatch(sent.join(''), /删掉啦/);
});

for (const isGroup of [true, false]) {
  test('owner character request reaches agy in ' + (isGroup ? 'group' : 'private') + ' chat', async t => {
    const { post, runs, spawns, privateJobs } = await makeMediaBridge(t);
    const request = '让gpt画一张芙宁娜';
    await post(isGroup ? groupMsg(OWNER, '@助手 ' + request, { isAtSelf: true })
      : groupMsg(OWNER, request, { isGroup, chatId: OWNER, chatName: 'Owner' }));
    for (let i = 0; i < 100 && !runs.length; i++) await sleep(20);
    assert.equal(runs.length, 1);
    assert.match(runs[0].prompt, /让gpt画一张芙宁娜/);
    assert.deepEqual([...spawns, ...privateJobs], []);
  });
}

test('explicit owner slash command retains direct GPT image dispatch', async t => {
  const { post, runs, spawns, approved } = await makeMediaBridge(t);
  await post(groupMsg(OWNER, '@助手 /gpt画图 芙宁娜', { isAtSelf: true }));
  const spawn = await ownerImageJob(approved, spawns);
  assert.match(spawn.task, /\/image 芙宁娜$/);
  assert.equal(spawn.reference, undefined);
  assert.equal(runs.length, 0);
});

test('queued replies respect the batch, identity, recall, text, order and time limits', () => {
  const at = Date.parse('2026-12-17T18:20:44+08:00');
  const bot = (messageId, extra = {}) => ({ messageId, timestamp: at + 2000, isSelf: true, text: 'reply', ...extra });
  const old = bot(1, { timestamp: at - 2000 });
  const trigger = bot('current', { timestamp: at });
  const anonymous = bot(null, { isSelf: false, fromMe: true });
  const sameSecond = bot(2, { timestamp: at, isSelf: false, senderId: '123' });
  const raw = [
    old, bot('current'), trigger, sameSecond, anonymous, anonymous, bot('2'), bot('1'),
    bot('other', { isSelf: false, userId: '456' }), bot('recalled', { recalled: true }),
    bot('revoked'), bot('empty', { text: '  ', attachments: [{ type: 'image' }] }),
    bot('sticker', { text: '[表情包 id=123 描述:猫]', attachments: [{ type: 'sticker' }] }),
    bot('image', { text: '[图片:cat.jpg]' }), bot('stale', { timestamp: at + 300001 }),
    bot('skew', { timestamp: at - 1 }), bot('invalid', { timestamp: NaN }),
  ];
  const before = beforeBatch(raw, [trigger]);
  const select = recent => queuedSelfReplies(before, recent, [trigger], m => m.timestamp, {
    selfId: 123, isRecalled: m => m.messageId === 'revoked',
  });
  assert.deepEqual(before, [old]);
  const replies = select(raw);
  assert.deepEqual(replies.map(m => m.messageId), [2, null]);
  assert.ok(replies.every(m => m.isSelf));
  assert.equal(anonymous.isSelf, false);
  const many = Array.from({ length: 8 }, (_, i) => bot(10 + i, { timestamp: at + 300000 }));
  assert.deepEqual(select(many), many.slice(-6));
});

test('18:20:52 context rollover sees the queued reply, leaves 18:20:45 for the next turn', async t => {
  const at = sec => Date.parse('2026-12-17T18:20:00+08:00') + sec * 1000;
  let now = at(44);
  t.mock.method(Date, 'now', () => now);
  const summaries = [];
  const gate = Promise.withResolvers();
  const { sessions, client, runs, post, resolvedCalls } = await makeMediaBridge(t, {
    enqueue: task => gate.promise.then(task),
    shouldRolloverSession: s => s.contextTokens >= 100000,
    summarize: async ({ messages }) => { summaries.push(messages); return '前情'; },
  });
  const key = 'wx_group:' + GROUP;
  const reply = '这一排冰溜子在黑夜里透亮透亮的';
  const photo = { type: 'image', svrId: '900023', localId: 23 };
  client.recordIncoming(groupMsg(USER_A, '@助手', { timestamp: at(17) }));
  client.recordIncoming(groupMsg(USER_A, '[图片]', { timestamp: at(23), serverId: photo.svrId, attachments: [photo] }));
  sessions.set(key, { sessionId: 'turn-1', contextTokens: 100000, lastActiveAt: at(46) });
  const trigger = groupMsg(USER_A, '@助手 评价一下我拍的照片', {
    isAtSelf: true, quotedServerId: photo.svrId, quotedAttachment: photo, quotedText: '[图片]',
  });
  await post(trigger);
  client.recordIncoming(groupMsg(USER_B, '中间消息', { timestamp: at(45) }));
  now = at(46);
  client.recordOutgoing({ sessionKey: key, selfId: BOT, isGroup: true, chatId: GROUP, text: reply });
  now = at(52);
  gate.resolve();
  await t.waitFor(() => assert.equal(runs.length, 1));
  assert.equal(runs[0].isFreshWindow, true);
  assert.equal(summaries.length, 1);
  assert.deepEqual(summaries[0].map(m => m.text), ['@助手', '[图片]', reply]);
  assert.equal(summaries[0].at(-1).isSelf, true);
  assert.match(runs[0].prompt, /Group history[^]*助手\(你\): 这一排冰溜子/);
  assert.doesNotMatch(runs[0].prompt, /中间消息/);
  assert.deepEqual(resolvedCalls.map(c => c.svrId), [photo.svrId]);

  // Keep the missed user outside the four-message overlap so only the cursor can recover it.
  for (let i = 53; i < 57; i++) client.recordIncoming(groupMsg(USER_B, 'later' + i, { timestamp: at(i) }));
  now = at(57);
  await post(groupMsg(USER_A, '@助手 再聊聊', { isAtSelf: true }));
  await t.waitFor(() => assert.equal(runs.length, 2));
  assert.equal(runs[1].isFreshWindow, false);
  assert.match(runs[1].prompt, /Group history[^]*中间消息/);
  assert.doesNotMatch(runs[1].prompt, /这一排冰溜子/);
});

for (const fresh of [false, true]) {
  test(`queued text only enters fresh prompts and never supplies lookback media (fresh=${fresh})`, async t => {
    const gate = Promise.withResolvers();
    const { sessions, client, runs, post, resolvedCalls, stickerFetchCalls } = await makeMediaBridge(t, {
      enqueue: task => gate.promise.then(task),
    });
    const key = 'wx_group:' + GROUP;
    if (!fresh) sessions.set(key, { sessionId: 'warm', isFreshWindow: false });
    const trigger = groupMsg(USER_A, '@助手 帮我看看这张图', { isAtSelf: true, timestamp: Date.now() - 2000 });
    await post(trigger);
    const bot = { sessionKey: key, selfId: BOT, isGroup: true, chatId: GROUP };
    client.recordOutgoing({ ...bot, text: '刚才已经说过啦', attachments: [{ type: 'image', svrId: '99111' }] });
    client.recordOutgoing({ ...bot, text: '[表情包]', attachments: [{ type: 'sticker', svrId: '99112' }] });
    gate.resolve();
    await t.waitFor(() => assert.equal(runs.length, 1));
    assert.equal(runs[0].isFreshWindow, fresh);
    assert.equal(runs[0].prompt.includes('刚才已经说过啦'), fresh);
    assert.match(runs[0].buildFreshPrompt(), /Group history[^]*刚才已经说过啦/);
    assert.deepEqual(resolvedCalls, []);
    assert.deepEqual(stickerFetchCalls, []);
  });
}

test('WeChat drawing command lookback stays anchored before a queued bot image', async t => {
  const gate = Promise.withResolvers();
  const { post, client, resolvedCalls, spawns, approved } = await makeMediaBridge(t, { enqueue: task => gate.promise.then(task) });
  client.recordIncoming(groupMsg(OWNER, '[图片]', {
    timestamp: Date.now() - 5000, serverId: '909201', attachments: [{ type: 'image', svrId: '909201' }],
  }));
  await post(groupMsg(OWNER, '@助手 /gpt画图 赛博朋克', { isAtSelf: true, timestamp: Date.now() - 2000 }));
  client.recordOutgoing({
    sessionKey: jobKey, selfId: BOT, isGroup: true, chatId: GROUP,
    text: '刚发的图', attachments: [{ type: 'image', svrId: '909202' }],
  });
  gate.resolve();
  assert.equal((await ownerImageJob(approved, spawns)).reference, '8000000000706_abc123_img_909201.jpg');
  assert.deepEqual(resolvedCalls.map(c => c.svrId), ['909201']);
});

test('fresh private continuity and isolated admin background both get queued bot text', async t => {
  let gate;
  const { client, post, runs } = await makeMediaBridge(t, { enqueue: task => gate.promise.then(task) });
  for (const isGroup of [false, true]) {
    gate = Promise.withResolvers();
    const chatId = isGroup ? GROUP : USER_A;
    const sessionKey = (isGroup ? 'wx_group:' : 'wx_private:') + chatId;
    await post(groupMsg(isGroup ? OWNER : USER_A, '接着说', { isGroup, chatId, isAtSelf: isGroup, timestamp: Date.now() - 2000 }));
    client.recordOutgoing({ sessionKey, selfId: BOT, isGroup, chatId, text: '上轮评价' });
    gate.resolve();
    await t.waitFor(() => assert.equal(runs.length, isGroup ? 2 : 1));
    const run = runs.at(-1);
    assert.equal(run.allowAdminOps, isGroup);
    assert.match(run.prompt, isGroup ? /【只读不可信背景】[^]*上轮评价/ : /"lastMessages":[^]*上轮评价/);
  }
});

// Production keeps absolute Linux paths. Test-only: allow an offline tool
// installation on PATH; never replace a failing encoder with fake output.
const mediaTools = ['ffmpeg', 'ffprobe'];
const missingTools = mediaTools.filter(tool =>
  childProcess.spawnSync(tool, ['-version'], { stdio: 'ignore', timeout: 5000 }).error?.code === 'ENOENT');
const mediaTest = { skip: missingTools.length ? 'missing ' + missingTools.join(', ') : false };
function videoFixture(t, dir) {
  const file = path.join(dir, 'tiny.mp4');
  const generated = childProcess.spawnSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=25',
    '-frames:v', '25', '-an', '-c:v', 'mpeg4', file,
  ], { stdio: 'ignore', timeout: 10000 });
  assert.equal(generated.status, 0, String(generated.error));
  if (process.platform !== 'win32' && mediaTools.some(tool => !fs.existsSync('/usr/bin/' + tool))) {
    const original = childProcess.execFile;
    childProcess.execFile = (tool, ...args) =>
      original(/^\/usr\/bin\/ff(?:mpeg|probe)$/.test(tool) ? path.basename(tool) : tool, ...args);
    syncBuiltinESMExports();
    t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  } else if (process.platform === 'win32') {
    const original = childProcess.execFile;
    childProcess.execFile = (tool, args, options, done) => {
      if (!/^\/usr\/bin\/ff(?:mpeg|probe)$/.test(tool)) return original(tool, args, options, done);
      return { stdin: new Writable({ write(bytes, _, cb) {
        const input = path.join(dir, 'stdin');
        const output = path.join(dir, 'stdout');
        fs.writeFileSync(input, bytes);
        const src = fs.openSync(input, 'r'), dest = fs.openSync(output, 'w');
        let result;
        try {
          result = childProcess.spawnSync(path.basename(tool), args, {
            timeout: options.timeout, stdio: [src, dest, 'ignore'],
          });
        } finally {
          fs.closeSync(src);
          fs.closeSync(dest);
        }
        cb();
        setImmediate(done, result.error || result.status, fs.readFileSync(output));
      } }) };
    };
    syncBuiltinESMExports();
    t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  }
  return file;
}

test('native video cover lookback never sends a JPEG to ffmpeg or exposes transport XML', async t => {
  const { client, post, runs, archive, dir, inboxBufferUploads, uploadedBytes } = await makeMediaBridge(t);
  const video = groupMsg(USER_A, 'alice:\n<msg><videomsg aeskey="SECRET"/></msg>', { localType: 43 });
  await post(video);
  await sleep(30);
  const stored = archive.getByServerId(jobKey, video.serverId);
  assert.equal(stored.text, '[视频]');
  assert.equal(stored.attachments[0].svrId, video.serverId);
  client.resolveMedia = async ({ kind, svrId }) => {
    assert.equal(kind, 'video');
    assert.equal(svrId, video.serverId);
    return { ok: true, kind: 'image', variant: 'video_thumb', filename: 'cover.jpg', localPath: path.join(dir, 'sample.jpg') };
  };
  await post(groupMsg(USER_A, '@助手 看看刚才的视频', { isAtSelf: true }));
  for (let i = 0; !runs.length && i < 600; ++i) await sleep(25);
  assert.deepEqual(inboxBufferUploads, ['cover.jpg']);
  assert.equal(uploadedBytes[0].toString('hex'), 'ffd8ffd9');
  assert.ok(runs[0].prompt.includes(VIDEO_THUMB_NOTE));
  assert.ok(!runs[0].prompt.includes(VIDEO_NOTE));
  assert.doesNotMatch(runs[0].prompt, /SECRET/);
});

test('direct and archived quoted videos and MP4 files produce real contact sheets', mediaTest, async t => {
  const { client, post, runs, archive, dir, inboxBufferUploads, uploadedBytes } = await makeMediaBridge(t);
  const file = videoFixture(t, dir);
  const calls = [];
  client.resolveMedia = async ({ kind, svrId }) => {
    calls.push([kind, svrId]);
    return { ok: true, kind, localPath: fs.realpathSync(file), size: fs.statSync(file).size, filename: 'tiny.mp4' };
  };
  archive.record({ sessionKey: jobKey, messageId: 'arch', serverId: '8123', userId: USER_A,
    timestamp: Date.now() - 3600000, text: '[视频]', attachments: [{ type: 'video' }] });
  await post(groupMsg(USER_A, '@助手 看视频', {
    isAtSelf: true, quotedServerId: '8123', quotedText: '14:0',
    attachments: [{ type: 62, svrId: '8124' }, { type: 'file', filename: 'tiny.MP4', svrId: '8125' }],
  }));
  for (let i = 0; !runs.length && i < 400; ++i) await sleep(25);
  assert.deepEqual(calls, [['video', '8123'], ['video', '8124'], ['file', '8125']]);
  assert.deepEqual(inboxBufferUploads, Array(3).fill(['clip.mp4', 'video-frames.jpg']).flat());
  for (let i = 0; i < 6; i += 2) {
    assert.equal(uploadedBytes[i].toString('ascii', 4, 8), 'ftyp');
    assert.ok(uploadedBytes[i + 1].length > 1000 && uploadedBytes[i + 1].readUInt16BE(0) === 0xffd8);
  }
  assert.match(runs[0].prompt, /连续采样画面/);
  assert.match(runs[0].prompt, /源视频没有音轨/);
  assert.doesNotMatch(runs[0].prompt, /14:0/);
});

test('concurrent previews serialize, release after failure and cancel queued work', mediaTest, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wx-ffmpeg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const buf = fs.readFileSync(videoFixture(t, dir));
  const abort = new AbortController();
  const failed = assert.rejects(videoPreview(Buffer.from('not media')), /processing failed/);
  const a = videoPreview(buf);
  const cancelled = assert.rejects(videoPreview(buf, abort.signal), { name: 'AbortError' });
  const b = videoPreview(buf);
  abort.abort();
  await Promise.all([failed, cancelled]);
  assert.deepEqual(await a, await b);
});

test('driver and persisted revocations both prevent quote resurrection and media lookup', async t => {
  const { post, archive, resolvedCalls, runs } = await makeMediaBridge(t);
  for (const id of ['90301', '90302']) {
    archive.record({ sessionKey: jobKey, serverId: id, messageId: 'old' + id, userId: USER_A,
      timestamp: Date.now() - 3600000, text: 'do-not-restore', attachments: [{ type: 'video' }] });
    if (id === '90301') archive.markRecalled(jobKey, id);
    await post(groupMsg(USER_A, '@助手 你好', { isAtSelf: true, quotedServerId: id, quotedType: 43,
      quotedRevoked: id !== '90301', quotedAttachment: { type: 'video', svrId: id } }));
  }
  await sleep(320);
  assert.ok(runs.length);
  assert.equal(resolvedCalls.length, 0);
  for (const run of runs) assert.doesNotMatch(run.prompt, /do-not-restore/);
});

test('quoted native video cover is uploaded as an image, without the frame note', async t => {
  const { post, client, runs, inboxBufferUploads, dir } = await makeMediaBridge(t);
  client.resolveMedia = async ({ kind, svrId }) => {
    assert.equal(kind, 'video');
    assert.equal(svrId, '90101');
    return { kind: 'image', variant: 'video_thumb', localPath: path.join(dir, 'sample.jpg'), filename: 'quoted.jpg' };
  };
  await post(groupMsg(USER_A, '@助手 这个是什么', { isAtSelf: true,
    quotedServerId: '90101', quotedType: 43, quotedText: '14:0' }));
  for (let i = 0; !runs.length && i < 600; ++i) await sleep(25);
  assert.deepEqual(inboxBufferUploads, ['quoted.jpg']);
  assert.ok(runs[0].prompt.includes(VIDEO_THUMB_NOTE));
  assert.ok(!runs[0].prompt.includes(VIDEO_NOTE));
  assert.match(runs[0].prompt, /"quoted":true/);
});

test('preview falls back to container duration, enforces caps and rejects invalid output', async t => {
  const original = childProcess.execFile;
  let duration = '0.04', jpeg = Buffer.from('ffd8ffd9', 'hex'), decoded = 0;
  childProcess.execFile = (tool, args, options, callback) => {
    if (!tool.startsWith('/usr/bin/ff')) return original(tool, args, options, callback);
    assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'cache,pipe');
    assert.equal(args[args.indexOf('-i') + 1], 'cache:pipe:0');
    return { stdin: new Writable({ write(bytes, _, cb) {
      cb();
      if (tool.endsWith('probe')) {
        const streams = [{ width: 80, height: 64, duration: 'N/A' }];
        setImmediate(callback, null, Buffer.from(JSON.stringify({ streams, format: { duration } })));
      } else {
        decoded++;
        setImmediate(callback, null, jpeg, 'warning');
      }
    } }) };
  };
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = original; syncBuiltinESMExports(); });
  const data = Buffer.from('some data');
  assert.deepEqual(await videoPreview(data), jpeg);
  for (duration of [undefined, 'NaN', '0', '601']) {
    await assert.rejects(videoPreview(data), /Unsupported video/);
  }
  assert.equal(decoded, 1);
  duration = '1';
  jpeg = Buffer.from('bad output');
  await assert.rejects(videoPreview(data), /Missing video frames/);
});

test('unverified quote blocks cached recovery and automatic lookback', async t => {
  const { post, archive, resolvedCalls, runs } = await makeMediaBridge(t);
  archive.record({ sessionKey: jobKey, serverId: '90201', messageId: 'old', userId: USER_A,
    timestamp: Date.now() - 2000, text: '[视频]', attachments: [{ type: 'video' }] });
  await post(groupMsg(USER_A, '@助手 看看视频', { isAtSelf: true,
    quotedServerId: '90201', quotedUnavailable: true }));
  for (let i = 0; !runs.length && i < 100; ++i) await sleep(25);
  assert.equal(runs.length, 1);
  assert.deepEqual(resolvedCalls, []);
});

test('WeChat explicit Codex setup spawns a job while March requests reach the owner Gemini turn', async t => {
  const { runs, spawns, post } = await makeMediaBridge(t);
  const send = text => post(groupMsg(OWNER, text, { isGroup: false, chatId: OWNER, chatName: 'Owner' }));
  await send('调用codex帮我设置一下每天刷完日常自动去刷一次差分宇宙');
  const job = await waitForSpawn(spawns);
  assert.equal(job[3], 'model=gpt-6-3-astra | 帮我设置一下每天刷完日常自动去刷一次差分宇宙');
  assert.equal(runs.length, 0);
  for (const text of ['你去帮我设置一下每天刷完日常自动去刷一次差分宇宙', '三月七进度',
    '改刷信用点', '开一把差分宇宙', '/m7 每天刷完日常自动跑差分宇宙', '三月七的剧情怎么样？']) {
    await send(text);
    for (let i = 0; i < 100 && !runs.length; i++) await sleep(20);
    const [turn] = runs.splice(0);
    assert.ok(turn?.prompt.includes(text), text);
    assert.equal(turn.model, 'mock');
    assert.equal(turn.allowAdminOps, true);
  }
  assert.equal(spawns.length, 1);
});

test('quoted text selfie starts without approval and keeps real driver IDs', async t => {
  const { post, client, archive, approved } = await makeMediaBridge(t, {
    runImpl: () => ({ text: '我先申请 [NEON_REQ:/image 元气自拍]', usage: {} }),
  });
  const sent = [];
  client.sendText = async req => {
    assert.ok(!('atWxids' in req));
    sent.push(req.text);
    return { ok: true, localId: 20 + sent.length, serverId: String(90000 + sent.length) };
  };
  await post(groupMsg(USER_A, '@助手 发自拍看看', {
    isAtSelf: true, quotedType: 1, quotedServerId: '456', quotedText: '普通聊天',
  }));
  await t.waitFor(() => assert.match(sent[0], /画图已启动/));
  assert.doesNotMatch(sent.join(''), /审批|申请|wxid_|没能确认/);
  const key = 'wx_group:' + GROUP;
  const row = archive.getByServerId(key, '90001');
  const cached = client.getRecent(key).find(m => m.serverId === '90001');
  assert.equal(row.localId, 21);
  assert.equal(cached.localId, 21);
  assert.equal(row.messageId, cached.messageId);
  assert.equal(approved[0].approvedByQq, undefined);
  const job = await waitForSpawn(approved);
  assert.equal(job.reference, 'assistant_self');
});

test('unavailable reference suppresses premature promise and never queues a job', async t => {
  const { post, client, approved } = await makeMediaBridge(t, {
    runImpl: () => ({ text: '先申请喵 [NEON_REQ:/image 改成水彩风]', usage: {} }),
  });
  const sent = [];
  client.sendText = async req => { sent.push(req.text); return { ok: true }; };
  await post(groupMsg(USER_A, '@助手 改图', {
    isAtSelf: true, quotedType: 3, quotedText: '[图片]', quotedAttachment: { type: 'image' },
  }));
  await t.waitFor(() => assert.match(sent.join(''), /没能确认参考图/));
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], /申请|审批/);
  assert.equal(approved.length, 0);
});

test('video resource conflict is terminal with explicit feedback', async t => {
  const { post, client, runs, inboxBufferUploads } = await makeMediaBridge(t);
  let calls = 0;
  client.resolveMedia = async () => { calls++; return { ok: false, code: 'media_kind_conflict' }; };
  await post(groupMsg(USER_A, '@助手 看视频', { isAtSelf: true, attachments: [{ type: 'video', svrId: '111' }] }));
  await t.waitFor(() => assert.equal(runs.length, 1));
  assert.equal(calls, 1);
  assert.match(runs[0].prompt, /资源类型不一致/);
  assert.deepEqual(inboxBufferUploads, []);
});

test('location redaction covers bridge history, archive and quoted preview', async t => {
  const ingested = [];
  const { client, post, archive } = await makeMediaBridge(t, {
    ingestRemoteChatTurn: async (_, payload) => ingested.push(...payload.messages),
  });
  const raw = '<location x="12.345" y="67.89" fromusername="wxid_private"/>';
  const evt = groupMsg(USER_A, raw, { localType: 48, quotedServerId: '1234567', quotedType: 48, quotedText: raw });
  await post(evt);
  const key = 'wx_group:' + GROUP;
  const row = archive.getByServerId(key, evt.serverId);
  assert.equal(row.text, '[位置]');
  assert.equal(row.quotedText, '[位置]');
  assert.equal(ingested[0].text, '[位置]');
  assert.equal(ingested[0].quotedText, '[位置]');
  assert.doesNotMatch(JSON.stringify(client.getRecent(key)), /12\.345|fromusername|<location/);
});

test('interleaved media retains distinct source tags and speakers', async t => {
  const { post, runs, heartflow } = await makeMediaBridge(t);
  heartflow.shouldReply = async () => ({ shouldReply: true, decisionKind: 'proactive_pass' });
  for (const [user, name, id] of [[USER_A, '小甲', '7001'], [USER_B, '小乙', '7002']]) {
    await post(groupMsg(user, '这张图怎么样', { senderName: name, attachments: [{ type: 'image', svrId: id }] }));
  }
  await t.waitFor(() => assert.equal(runs.length, 1));
  for (const [tag, name, id] of [['M1', '小甲', '7001'], ['M2', '小乙', '7002']]) {
    const binding = '"sourceTag":"' + tag + '","speaker":"' + name + '"';
    assert.ok(runs[0].prompt.includes('"sourceTag":"' + tag + '","senderName":"' + name + '"'));
    assert.ok(runs[0].prompt.split(binding)[1]?.split('}')[0].includes('img_' + id));
  }
});

test('one failed passive sample suppresses all sticker downloads in the message', async t => {
  let samples = 0;
  const vault = { stealEnabled: true, reserveSteal() { samples++; return { status: 'skipped' }; } };
  const { post, stickerFetchCalls } = await makeMediaBridge(t, { vault, stickerVaultEnabled: true });
  const att = { type: 'sticker', md5: 'a'.repeat(32), cdnUrl: 'https://example.invalid/sticker' };
  await post(groupMsg(USER_A, '[表情包]', { attachments: [att, att] }));
  assert.equal(samples, 1);
  assert.equal(stickerFetchCalls.length, 0);
});

test('only a directed owner decision can deny a pending workspace task', async t => {
  const { client, post, approved } = await makeMediaBridge(t);
  const sent = [];
  client.sendText = async ({ text }) => { sent.push(text); return { ok: true }; };
  await post(groupMsg(USER_A, '@助手 /gpt 写论文', { isAtSelf: true }));
  await t.waitFor(() => assert.match(sent[0], /审批 #1/));
  await post(groupMsg(USER_B, '同意 #1'));
  await post(groupMsg(OWNER, '我同意'));
  await post(groupMsg(OWNER, '@助手 达咩', { isAtSelf: true }));
  await t.waitFor(() => assert.ok(sent.some(text => /已拒绝审批 #1/.test(text))));
  assert.deepEqual(approved, []);
});

test('wx avatar bytes are returned only through the authenticated tool', async t => {
  const { tool, dir, client, runs, post, inboxBufferUploads } = await makeMediaBridge(t);
  let target;
  client.resolveAvatar = async request => {
    target = request;
    return { path: path.join(dir, 'sample.jpg'), filename: 'avatar.jpg', displayName: '助手' };
  };
  await post(groupMsg(USER_A, '@助手 把你头像图片改为3mm头发', { isAtSelf: true }));
  await sleep(180);
  assert.equal(target, undefined);
  assert.deepEqual(inboxBufferUploads, []);
  assert.match(runs[0].prompt, /把你头像图片改为3mm头发/);
  assert.equal((await tool('get_user_avatar', {}, 'wrong')).status, 401);
  const result = await (await tool('get_user_avatar', { target_name: 'self' })).json();
  assert.equal(target.targetName, '助手');
  assert.deepEqual(target.ownerIds, [OWNER]);
  assert.equal(result.image_base64, Buffer.from('ffd8ffd9','hex').toString('base64'));
  assert.equal(result.path, undefined);
});

test('wx member slash summary bypasses proactive judge, injects real history plus owner session hiss', async t => {
  const { post, runs } = await makeMediaBridge(t);
  await post(groupMsg(USER_A, '猫粮价格涨了！'));
  await sleep(120);
  await post(groupMsg(USER_A, '/哈气开'));
  await post(groupMsg(OWNER, '/哈气开'));
  await post(groupMsg(USER_A, '/总结 200'));
  await sleep(200);
  assert.equal(runs.length, 1);
  assert.match(runs[0].prompt, /大额群聊归档数据[\s\S]*猫粮价格涨了[\s\S]*本会话已启用哈气模式/);
  assert.match(runs[0].buildFreshPrompt(), /本会话已启用哈气模式/);
});

test('wx owner quote keeps expanded forward as data and can look back without a quote', async t => {
  const { tool, post, runs } = await makeMediaBridge(t);
  const text = '[合并转发: 聊天记录]\n小熊: 明天去公园';
  const original = groupMsg(USER_A, text);
  await post(original);
  await sleep(100);
  await post(groupMsg(OWNER, '@助手 帮我写', { isAtSelf: true, quotedServerId: original.serverId, quotedText: '聊天记录' }));
  await sleep(200);
  assert.match(runs[0].prompt, /quotedText.*明天去公园/);
  await post(groupMsg(USER_B, '看看这个转发的聊天记录里有啥'));
  await sleep(200);
  assert.equal(runs.length, 1);
  assert.match((await (await tool('get_recent_forward')).json()).content, /明天去公园/);
});

test('wx avatar client posts target fields to the authenticated driver route', async () => {
  let call;
  const client = new WeChatClient({ sendEnabled: true, driverUrl: 'http://127.0.0.1:1', token: 'local',
    fetchImpl: async (url, options) => {
      call = { url, options };
      return new Response(JSON.stringify({ ok: true, path: 'avatar.jpg' }));
    } });
  const fields = { chatId: GROUP, userId: USER_A, ownerIds: [OWNER] };
  assert.equal((await client.resolveAvatar(fields)).path, 'avatar.jpg');
  assert.match(call.url, /\/avatar\/resolve$/);
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.headers.Authorization, 'Bearer local');
  assert.deepEqual(JSON.parse(call.options.body), fields);
});

test('wx member feeds a quoted sticker with no admin privileges and keeps the reply', async t => {
  const saved = [], sent = [];
  const vault = { stealSticker: opts => { saved.push(opts); return { ok: true }; } };
  const { client, post, runs } = await makeMediaBridge(t, { vault,
    runImpl: () => ({ text: '收到啦[CTRL:sticker feed][CTRL:sticker del last][CTRL:group_add 9999][CTRL:model other]', usage: {} }),
  });
  client.sendText = async ({ text }) => { sent.push(text); return { ok: true }; };
  for (let i = 0; i < 2; i++) {
    await post(groupMsg(USER_A, '@助手 收藏这张', { isAtSelf: true, quotedServerId: '940012',
      quotedAttachment: { type: 'sticker', svrId: '940012', md5: 'a'.repeat(32), cdnUrl: 'https://example.test/sticker' },
    }));
    await t.waitFor(() => assert.equal(sent.length, i+1));
  }
  assert.equal(runs[0].allowAdminOps, false);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].force, false);
  assert.equal(saved[0].recommended, true);
  assert.deepEqual(saved[0].buffer, SAMPLE_PNG);
  assert.equal(sent[0], '收到啦');
  assert.match(sent[1], /收到啦.*一分钟/s);
});

test('public image delivery rejects workspace output and sends the bound image', async t => {
  const { finish, client } = await makeMediaBridge(t);
  const job = { ...imageJob, task: '/image 星空', admin_full_access: false, approved_by_qq: '' };
  let sent = 0;
  client.sendImage = async () => {
    sent++;
    return { ok: true, confirmedInDb: true, serverId: '910002', localId: 43 };
  };
  assert.equal(await finish({ ...job, codex_result: 'workspace' }), false);
  assert.equal(await finish(job), true);
  assert.equal(sent, 1);
});

test('public banana command reaches model with engine policy without GPT job', async t => {
  const { post, runs, approved, spawns } = await makeMediaBridge(t);
  await post(groupMsg(USER_A, '/banana 星空'));
  await t.waitFor(() => assert.equal(runs.length, 1));
  assert.match(runs[0].prompt, /指定 .banana.*image-generator/);
  assert.match(runs[0].prompt, /banana 星空/);
  assert.deepEqual([...approved, ...spawns], []);
});
