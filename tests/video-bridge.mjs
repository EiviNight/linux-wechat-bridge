// Exercise the actual selection
// and native video loop in isolation, without starting the app or making requests.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { publicNickname } from '../bridge/src/group-blacklist.mjs';
import { VIDEO_THUMB_NOTE, VIDEO_FAILURE } from '../bridge/src/video-preview.mjs';
import { createVideoPreload } from '../bridge/src/video-preload.mjs';
import { validId, quoteId, WeChatClient } from '../bridge/src/wechat-client.mjs';

const source = readFileSync(new URL('../bridge/src/index.mjs', import.meta.url), 'utf8');
function part(begin, end) {
  const i = source.indexOf(begin);
  const j = source.indexOf(end, i);
  assert.ok(i >= 0 && j > i, begin);
  return source.slice(i, j);
}
const harness = `
  ${part('const MEDIA_LOOKBACK_RE', 'const STICKER_EXTENSIONS')}
  ${part('const VIDEO_RETRY_NOTE', 'function sessionKey').replace('export function', 'function')}
  ${part('const autoConsumedMedia', 'const selfNames = new Set')}
  ${part('function selectRecentMediaCandidates', 'function addMediaErrorNote')}
  async function processVideo(evt, candidates) {
    const approvedMedia = null, patTurn = false, paymentTurn = false;
    const messages = [evt], key = 'chat', pendingConsumedMedia = [], mediaNotes = new Set(), uploadedMedia = [];
    candidateLoop: for (const {att, source, quoted, binding = mediaSource(source, messages, quoted)} of candidates) {
      const note = text => mediaNotes.add(text);
      const trace = (stage, code) => log('inbound media', stage, code, binding.sourceTag);
      ${part('let video = isVideoType(att.type)', 'if (mediaFailed) mediaNotes.add')}
    return [...mediaNotes].join(' ');
  }
  ({collectInboundMedia, processVideo})
`;

const video = { type: 'video', svrId: '123', localId: 2 };
const original = { senderId: 'a', chatId: 'chat', timestamp: Date.now() - 1000, attachments: [video] };
const full = { ok: true, kind: 'video', variant: 'video', filename: 'a.mp4', localPath: '/mock/a.mp4', size: 100 };
const cover = { ...full, kind: 'image', variant: 'video_thumb', filename: 'a.jpg', localPath: '/mock/a.jpg' };
const missing = { ok: false, code: 'media_not_downloaded', error: 'private-text' };
const calls = [], logs = [], uploads = [], loads = [];
let results, revoked, onWait, size, onLoad, blocked;
const context = {
  createHash, publicNickname, VIDEO_THUMB_NOTE, VIDEO_FAILURE,
  validId, quoteId, isVideoType: type => ['video', 43, 62].includes(type), isVideoName: n => /\.mp4$/i.test(n),
  stickers: { wantsImageLookback: () => false, wantsDeepStickerInspect: () => false },
  isStickerImage: () => false, isDirect: item => !!item.isAtSelf, stripMediaPlaceholders: s => s,
  isRevoked: (_, item) => !!item.revoked, quotesRevoked: () => revoked,
  signal: new AbortController().signal, sleep: async () => onWait?.(),
  isChatAllowed: () => !blocked, isGroupUserBlocked: () => false,
  isAnyRevoked: (_, item) => !!item.revoked || revoked,
  wechatClient: {resolveMedia: async args => { calls.push(args); return results.shift(); },
    loadVideo: async args => { loads.push(args); onLoad?.(); }},
  config: {groupMaxFileMb: 1}, VIDEO_LIMIT: 50 * 1048576, isAdminWx: () => false,
  media: {isBlockedGroupFileExt: () => false}, stat: async () => ({ isFile: () => true, size }),
  realpath: async p => p, log: (...args) => logs.push(args),
  uploadResolvedMedia: async (_, file, info, signal, isVideo, stage, allowed) => {
    assert.ok(allowed());
    uploads.push(isVideo ? 'video' : 'cover');
    return isVideo ? {files: [], code: 'ok', note: 'ok'} : 'mock';
  },
};
const {collectInboundMedia, processVideo} = runInNewContext(harness, context);
context.videoPreload = createVideoPreload({client: context.wechatClient, log: context.log, allowed: () => true, env: {}});
const question = { senderId: 'a', chatId: 'chat', text: '听听' };
function select(text, historySnapshot = [original], attrs = {}) {
  const evt = { ...question, text, ...attrs };
  const result = collectInboundMedia({evt, messages: [evt], historySnapshot, key: 'chat'});
  assert.equal(result.mediaFailed, false);
  return result.candidates;
}
for (const text of ['看看', '再听听', '看一下', '听听', '这段视频有声音吗']) {
  assert.equal(select(text)[0]?.att, video);
}
for (const extra of [{chatId: 'elsewhere'}, {senderId: 'b'}, {revoked: true}, {timestamp: Date.now() - 190000}]) {
  assert.equal(select('听听', [{...original, ...extra}]).length, 0);
}
assert.equal(select('听听', [original, {...original, attachments: [{type:'image', svrId:'42'}]}]).length, 0);
const image = {type:'image', svrId:'42'};
const movie = {type:'file', filename:'clip.mp4', svrId:'43'};
assert.equal(select('看一下', [{...original, attachments:[image]}])[0]?.att, image);
assert.equal(select('听听', [{...original, attachments:[movie]}])[0]?.att, movie);
assert.equal(select('听听', [original], {isGroup:true}).length, 0);
assert.equal(select('听听', [original], {isGroup:true, isAtSelf:true})[0]?.att, video);
assert.equal(select('看看', [original], {quotedUnavailable: true}).length, 0);

async function exercise(sequence, {revoke = false, bytes = 100} = {}) {
  results = [...sequence];
  calls.length = uploads.length = logs.length = 0;
  revoked = false;
  size = bytes;
  onWait = () => { revoked = revoke; };
  const evt = {...question, quotedAttachment: video, isGroup: true};
  const notes = await processVideo(evt, select('听听', [], evt));
  assert.equal(calls.length, sequence.length);
  assert.ok(calls.every(c => c.chatId === 'chat' && c.svrId === '123' && c.kind === 'video'));
  assert.doesNotMatch(JSON.stringify(logs), /private-text|123|mock|a\.mp4/);
  return notes;
}
await exercise([cover, missing, full]);
await exercise([{...missing, code:'metadata_pending'}, full]);
assert.deepEqual(uploads, ['video']);
assert.match(await exercise([cover, cover, cover, missing]), /只取得微信视频封面/);
assert.deepEqual(uploads, ['cover']);
assert.match(await exercise(Array(4).fill(missing)), /原因未确认/);
assert.deepEqual(uploads, []);
await exercise([cover], {revoke: true});
assert.deepEqual(uploads, []);
await exercise([{...missing, status:403}]);
assert.deepEqual(uploads, []);
await exercise([full], {bytes:101});
assert.deepEqual(uploads, []);
assert.match(await exercise([{...full,size:2097152}], {bytes:2097152}), /超过 1 MB/);
assert.deepEqual(uploads, []);
console.log('OK: isolated selection, quote retries, cover, pending, revoke, denial, changed size, group limit');

const enabled = {...cover, canLoadVideo:true};
const quote = {...question, chatId:'room@chatroom', quotedServerId:'123', quotedAttachment:video, isGroup:true, isAtSelf:true};
mock.timers.enable({apis:['Date'], now: Date.now()});
async function auto(evt, expected, sequence=[enabled, full], candidates, hook, clicks='1', observed=true) {
  loads.length = uploads.length = logs.length = 0;
  results = [...sequence];
  revoked = false;
  size = 100;
  onLoad = hook;
  onWait = null;
  // Exercise the explicit path with background work disabled. A quote alone
  // never establishes permission to click a historical message.
  context.videoPreload = createVideoPreload({
    client: context.wechatClient, log: context.log, allowed: () => true,
    env: {WECHAT_VIDEO_PRELOAD_GROUP:'0', WECHAT_VIDEO_PRELOAD_PRIVATE:'0', WECHAT_VIDEO_ALLOW_CLICK:clicks}
  });
  if (observed) context.videoPreload.offer({
    localType:43, chatId:evt.chatId, isGroup:!!evt.isGroup, isSelf:false, selfId:'bot',
    senderId:evt.isGroup ? 'a' : evt.chatId, serverId:'123', timestamp:Date.now()
  });
  mock.timers.tick(4000);
  await processVideo(evt, candidates ?? [{att:video, source:evt, quoted:true}]);
  context.videoPreload.close();
  assert.equal(loads.length, expected);
  for (const request of loads) {
    assert.deepEqual(Object.keys(request).sort(), ['chatId','signal','svrId']);
    assert.equal(request.svrId, '123');
    assert.equal(request.chatId, evt.chatId);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private-text|123|mock|a\.mp4/);
}
await auto(quote, 1);
assert.deepEqual(uploads,['video']);
await auto(quote, 0, undefined, undefined, undefined, '0');
assert.deepEqual(uploads,['video']);
await auto(quote, 0, undefined, undefined, undefined, '1', false);
await auto({...quote, text:'识别这段视频'}, 1, Array(4).fill(enabled), undefined,
  () => { throw new Error('private-text'); });
assert.deepEqual(uploads,['cover']);
await auto(quote, 1, [enabled], undefined, () => {revoked = true;});
assert.deepEqual(uploads,[]);
await auto(quote, 0, [cover, full]);
await auto(quote, 0, [full]);
for (const attrs of [{text:'[视频]'}, {text:'不要识别这个视频'}, {text:'今天收到一个视频'},
                     {quotedServerId:'321'}, {quotedRevoked:true}, {isAtSelf:false}, {isSelf:true}]) {
  await auto({...quote, ...attrs}, 0);
}
blocked = true;
await auto(quote, 0);
blocked = false;
const recent = {userId:'a', sessionKey:'chat', serverId:'123'};
await auto(question, 1, undefined, [{att:video, source:recent}]);
await auto({...question,text:'分析股票'}, 0, undefined, [{att:video, source:recent}]);
await auto(question, 0, undefined, [{att:video, source:{...recent,chatId:'other'}}]);
await auto(question, 0, undefined, [{att:movie, source:recent}]);
await auto(question, 0, [enabled,full,enabled,full], Array(2).fill({att:video, source:recent}));
mock.timers.reset();
const disabled = new WeChatClient({driverUrl:'http://localhost',token:'synthetic',
  fetchImpl: async () => assert.fail('disabled request reached transport')});
await assert.rejects(disabled.loadVideo({chatId:'chat',svrId:'123'}), /Driver actions disabled/);
const client = new WeChatClient({driverUrl:'http://localhost',token:'synthetic',sendEnabled:true,
  fetchImpl: async (url, init) => {
    assert.ok(url.endsWith('/media/load-video'));
    assert.deepEqual(JSON.parse(init.body), {chatId:'chat',svrId:'123'});
    return {ok:true, status:200, text:async ()=>'{"ok":true}'};
  }});
await client.loadVideo({chatId:'chat',svrId:'123',filename:'ignore',x:1});
console.log('OK: opt-in, unique target, intent, history, request fields, abort on recall, fallback');
