// No server, platform, credentials, model or disk media.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createVideoPreload } from '../bridge/src/video-preload.mjs';
import { validId, WeChatClient } from '../bridge/src/wechat-client.mjs';
import { isChatAllowed } from '../bridge/src/config.mjs';
import { isVideoType } from '../bridge/src/video-preview.mjs';

const start = 1800000000000;
const dm = { chatId:'peer', senderId:'peer', selfId:'bot', isSelf:false, isGroup:false,
  text:'', localType:43, serverId:'123', timestamp:start, messageId:'msg' };
const group = { ...dm, chatId:'room@chatroom', isGroup:true, isAtSelf:false, localType:62,
  attachments:[{type:'video', svrId:'123', localId:5}] };
const cover = {ok:true, kind:'image', variant:'video_thumb', size:100, localPath:'private.jpg', canLoadVideo:true};
const full = {ok:true, kind:'video', variant:'video', size:200, mimeType:'video/mp4', localPath:'/mock/private.mp4'};
const pending = code => ({ok:false, code, error:'private'});
const flush = () => new Promise(resolve => setImmediate(resolve));
const syntheticFiles = {
  stat:async ()=>({isFile:()=>true, size:full.size}),
  realpath:async p=>p === full.localPath ? p : 'other.mp4'
};
function fixture(t, sequence, {env={}, allowed=()=>true, load, resolve}={}) {
  t.mock.timers.enable({apis:['Date','setTimeout'], now:start});
  const probes = [], loads = [], logs = [];
  const tick = async (...times) => {
    for (const ms of times) { t.mock.timers.tick(ms); await flush(); }
  };
  const client = {
    async resolveMedia(x) {
      probes.push(x);
      return resolve ? resolve(x) : sequence.shift();
    },
    async loadVideo(x) {
      loads.push(x);
      return load ? load(x) : {ok:true,ready:true};
    },
  };
  const log = (...v) => logs.push(v.join(' '));
  const api = createVideoPreload({ client, log, allowed, env, files:syntheticFiles });
  t.after(() => {
    api.close();
    for (const line of logs) assert.match(line, /^video preload status=(queued|full|original|cover|cover_only|cancelled|timeout|denied|failed|load_failed|load_returned|load_unavailable)$/);
    for (const r of probes) {
      assert.deepEqual(Object.keys(r).sort(), ['chatId','kind','signal','svrId']);
      assert.equal(r.kind, 'video');
    }
    for (const r of loads) assert.deepEqual(Object.keys(r).sort(), ['chatId','signal','svrId']);
  });
  return {api, client, log, logs, probes, loads, tick};
}

test('private empty text and unmentioned group burst, same server ID in distinct chats, natural upgrade', async t => {
  const {api, probes, loads, tick, logs} = fixture(t, [cover, full, full]);
  api.offer(dm);
  api.offer({...dm, messageId:'duplicate'});
  api.offer(group);
  await tick(1499);
  assert.equal(probes.length,0);
  await tick(1);
  assert.deepEqual(probes.map(r=>r.chatId), ['peer','room@chatroom']);
  api.offer(group);
  await tick(2000);
  api.offer(dm);
  await tick(5000);
  assert.equal(probes.length,3);
  assert.equal(loads.length,0);
  assert.equal(logs.filter(s=>s.endsWith('=original')).length,2);
});

test('pending metadata, absent media, then a confirmed cover, one protected request and re-probe', async t => {
  const {api,tick,loads,logs,probes} = fixture(t, [pending('metadata_pending'),pending('media_not_downloaded'),
    pending('media_metadata_unavailable'),cover,cover,full]);
  api.offer(group);
  await tick(1500,2000,3000);
  assert.equal(loads.length,0);
  await tick(4500,6000,8000);
  assert.equal(loads.length,1);
  assert.equal(loads[0].svrId,'123');
  assert.equal(loads[0].chatId,group.chatId);
  assert.equal(probes.length,6);
  assert.ok(logs.at(-1).endsWith('=original'));
});

test('size change, path redirect and invalid media metadata do not count as original', async t => {
  const {api,tick,loads,logs} = fixture(t, [
    {...full,size:201}, {...full,localPath:'/mock/redirect.mp4'}, {...full,mimeType:'image/jpeg'}, full
  ]);
  api.offer(dm);
  await tick(1500,2000,3000);
  assert.deepEqual(logs,['video preload status=queued']);
  await tick(4500);
  assert.ok(logs.at(-1).endsWith('=original'));
  assert.equal(loads.length,0);
});

test('first permitted cover at the retry limit still gets a final cache check', async t => {
  const {api,tick,loads,logs} = fixture(t,[...Array(6).fill(pending('not_in_local_history')),cover,full]);
  api.offer(dm);
  await tick(1500,2000,3000,4500,6000,8000,10000,2000);
  assert.equal(loads.length,1);
  assert.ok(logs.at(-1).endsWith('=original'));
});

test('group opt-out, private cache only, global no-click also gates explicit requests', async t => {
  const {api, tick, probes, loads, logs} = fixture(t, Array(7).fill(cover),
    {env:{WECHAT_VIDEO_PRELOAD_GROUP:'0',WECHAT_VIDEO_ALLOW_CLICK:'0'}});
  api.offer(group);
  api.offer(dm);
  await tick(1500,2000);
  await api.request(probes[0],cover);
  await tick(3000,4500,6000,8000,10000);
  assert.equal(probes.length,7);
  assert.ok(probes.every(r=>r.chatId===dm.chatId));
  assert.equal(loads.length,0);
  assert.ok(logs.at(-1).endsWith('=cover_only'));
});

test('reject non-native, old, malformed, self, quote, forward and ambiguous inputs before resolving', async t => {
  const {api, probes, logs, tick} = fixture(t, []);
  for (const change of [
    {localType:49},{localType:1},{localType:'video'},{eventType:'revoke'},{isHistory:true},
    {forwarded:true},{quotedServerId:'456'},{text:'<appmsg>'},{quotedAttachment:group.attachments[0]},
    {revokedServerId:'123'}, {quotedSenderName:'other'}, {quotedFilename:'clip.mp4'}, {localPath:'other.mp4'},
    {attachments:[{...group.attachments[0],isForwarded:true}]}, {attachments:[{...group.attachments[0],senderId:'other'}]},
    {localId:9,attachments:group.attachments},
    {recalled:true},{revoked:true},{isSelf:true},{fromMe:true},{selfId:dm.senderId},{isSelf:undefined},
    {timestamp:undefined},{timestamp:start-61000},{timestamp:start+6000},{senderId:'other'},
    {chatId:'room@chatroom'},{serverId:123},{serverId:'0'},{serverId:'18446744073709551616'},
    {serverId:undefined},{svrId:'888'},{attachments:[{type:'file',svrId:'123',filename:'clip.mp4'}]},
    {attachments:[{type:'video',svrId:'456'}]},{attachments:[{type:'video',svrId:'123',localPath:'private'}]},
    {attachments:[...group.attachments,...group.attachments]},
  ]) api.offer({...dm,...change});
  await tick(3000);
  assert.deepEqual([logs.length,probes.length],[0,0]);
});

test('unexpected identity, protocol conflict or error cannot authorize either click path', async t => {
  const bad = [{chatId:'elsewhere'}, {svrId:'999'}, {serverId:'999'}, {status:503},
    {error:'private'}, {code:'media_kind_conflict'}].map(extra=>({...cover,...extra}));
  const {api,tick,loads,probes,logs} = fixture(t,[...bad],{env:{WECHAT_VIDEO_PRELOAD_GROUP:'0'}});
  bad.forEach((_,i)=>api.offer({...dm,serverId:String(i+1)}));
  api.offer(group);
  await tick(3500);
  assert.equal(probes.length,bad.length);
  assert.equal(logs.filter(s=>s.endsWith('=failed')).length,bad.length);
  assert.ok(api.canRequest(group.chatId,group.serverId,cover));
  for (const file of bad) await api.request({chatId:group.chatId,svrId:group.serverId,signal:new AbortController().signal},file);
  assert.equal(loads.length,0);
});

test('last-round desktop contention rechecks the cache before touching the next target', async t => {
  const {api,tick,loads,probes,logs} = fixture(t,[],{
    resolve: x => {
      if (Date.now() < start + 35000) throw Object.assign(Error('private'), {code:'metadata_pending'});
      return x.svrId==='2' && Date.now() > start + 35000 ? full : cover;
    }
  });
  for (const serverId of ['1','2','3']) api.offer({...dm,serverId});
  await tick(1500,2000,3000,4500,6000,8000,10000);
  assert.deepEqual(loads.map(r=>r.svrId),['1']);
  await tick(2000,3500,2000);
  assert.deepEqual(loads.map(r=>r.svrId),['1','3']);
  assert.equal(probes.filter(r=>r.svrId==='2').length,8);
  assert.equal(logs.filter(s=>s.endsWith('=original')).length,1);
});

test('group opt-out alone leaves private loading on and performs no group probes', async t => {
  const {api,tick,loads,probes} = fixture(t,[cover,cover,full],{env:{WECHAT_VIDEO_PRELOAD_GROUP:'0'}});
  api.offer(group);
  api.offer(dm);
  await tick(1500,2000,3000);
  assert.deepEqual(probes.map(r=>r.chatId),['peer','peer','peer']);
  assert.deepEqual(loads.map(r=>r.chatId),['peer']);
});

test('load error or ready flag never substitutes for original, no repeated click via explicit path', async t => {
  const {api,tick,probes,loads,logs} = fixture(t,[cover,cover,cover,full],{load:()=>{throw Error('private');}});
  api.offer(dm);
  await tick(1500,2000);
  assert.ok(logs.at(-1).endsWith('=load_failed'));
  await api.request(probes[0],cover);
  await tick(3000,4500);
  assert.equal(loads.length,1);
  assert.ok(logs.at(-1).endsWith('=original'));
});

test('denial and wrong variant stop, absence of driver permission permits cache checks only', async t => {
  const {api, probes, loads, logs, tick} = fixture(t, [
    {...pending('metadata_pending'),status:403}, {...cover,variant:'thumb'}, {...cover,canLoadVideo:false},
    {...cover,canLoadVideo:false}, full
  ]);
  for (const serverId of ['1','2','3']) api.offer({...dm,serverId});
  await tick(1500,2000,3000);
  assert.deepEqual(probes.map(x=>x.svrId), ['1','2','3','3','3']);
  assert.deepEqual(loads,[]);
  assert.ok(logs.includes('video preload status=denied'));
});

test('recall aborts in-flight resolution, late results ignored, shutdown aborts load and queued work', async t => {
  let release;
  const {api,tick,probes,loads} = fixture(t,[],{
    resolve: x=>x.chatId===dm.chatId ? new Promise(done=>{release=done;}) : cover,
    load: x=>new Promise(done=>x.signal.addEventListener('abort',()=>done({ok:false})))
  });
  api.offer(dm);
  api.offer(group);
  await tick(1500);
  api.cancel('peer','123');
  assert.ok(probes[0].signal.aborted);
  release(cover);
  await tick(2000);
  assert.equal(loads.length,1);
  assert.equal(loads[0].chatId,group.chatId);
  api.offer({...dm,serverId:'456'});
  api.close();
  assert.ok(loads[0].signal.aborted);
  api.offer(dm);
  await tick(100000);
  assert.equal(probes.length,3);
});

test('bounded batch and hard deadline cancel outstanding requests', async t => {
  const {api, tick, probes, logs, loads} = fixture(t,[],{
    resolve:x=>new Promise(done=>x.signal.addEventListener('abort',()=>done(cover)))
  });
  for (let n=1;n<=40;n++) api.offer({...dm,serverId:String(n)});
  await tick(1500);
  assert.equal(probes.length,3);
  assert.equal(logs.filter(s=>s.endsWith('=full')).length,8);
  await tick(88500);
  assert.ok(probes.every(r=>r.signal.aborted));
  assert.equal(logs.filter(s=>s.endsWith('=timeout')).length,32);
  assert.equal(loads.length,0);
});

test('explicit and background calls share one in-flight attempt, cancelled on recall', async t => {
  const {api,tick,loads,probes,logs} = fixture(t,[cover,cover],{
    load: x=>new Promise(done=>x.signal.addEventListener('abort',()=>done({ok:true,ready:true})))
  });
  api.offer(group);
  await tick(1500,2000);
  assert.equal(loads.length,1);
  await api.request({...probes[0],signal:new AbortController().signal},cover);
  api.cancel(group.chatId,group.serverId);
  assert.equal(loads[0].signal.aborted,true);
  await tick(90000);
  assert.deepEqual([loads.length,probes.length],[1,2]);
  assert.ok(logs.at(-1).endsWith('=cancelled'));
});

test('batch click spacing, recheck current cache and authorisation before each attempt', async t => {
  let blocked = false;
  const {api,tick,loads,probes} = fixture(t,[],{resolve:()=>cover,allowed:e=>!blocked || e.serverId!=='2'});
  for (const serverId of ['1','2','3']) api.offer({...dm,serverId});
  await tick(1500,2000);
  assert.deepEqual(loads.map(x=>x.svrId),['1']);
  blocked = true;
  await tick(3000,4500);
  assert.deepEqual(loads.map(x=>x.svrId),['1','3']);
  assert.equal(probes.filter(x=>x.svrId==='2').length,2);
});

test('real bridge admission, single dispatch, ACL, archive, quiet, blacklist and in-flight recall', async t => {
  const {tick,client,log,probes,loads} = fixture(t,[],{resolve:()=>cover});
  const code = readFileSync(new URL('../bridge/src/index.mjs',import.meta.url),'utf8');
  function part(a,b) {
    const i=code.indexOf(a), j=code.indexOf(b,i);
    assert.ok(i>=0 && j>i);
    return code.slice(i,j);
  }
  const blocked = new Set(['muted']);
  const quiet = {allowed:true, wasQuiet:()=>false};
  const scheduled = [], recorded = [], recalled = new Set(['5']);
  const config = {allowedGroups:{values:new Set([group.chatId])},allowedPrivate:{values:new Set(['peer'])}};
  const {accept,videoPreload} = runInNewContext([
    part('function sessionKey(evt)', 'function messageMs'),
    part('let stopping = false;', 'let shutdownPromise;'),
    part('function isRevokeEvent(evt)', 'const STICKER_EXTENSIONS'),
    part('function redactIncoming(key, evt)', 'let stopping = false;'),
    part('function accept(evt)', 'const serialCommands ='),
    '({accept,videoPreload})'
  ].join('\n'),{
    createVideoPreload: options=>createVideoPreload({...options,env:{}}), wechatClient:client,log,
    config, quiet, isChatAllowed, isGroupUserBlocked:(_,id)=>blocked.has(id), isRevoked:(_,e)=>e.serverId==='4',
    messageArchive:{isRecalled:(_,id)=>recalled.has(id),markRecalled:(_,id)=>recalled.add(id)},
    validId, isVideoType, WeChatClient, pending:new Map(), inFlightBatches:[], routes:new Map(),
    rememberRevoked:()=>{}, revokeActiveReplies:()=>{}, rememberStickerMeta:()=>{}, hasStickerUrl:()=>false,
    publicMessage:e=>e, archiveRecordSafe:()=>{}, sendIngestTurn:()=>{}, scheduleIncoming:e=>scheduled.push(e),
    mediaTimestampMs:e=>e.timestamp, seen:new Map(),platformMessage:Symbol(),scrubQuote:(_,e)=>e, resolveIncomingQuote:(_,e)=>e
  });
  t.after(()=>videoPreload.close());
  client.recordIncoming = e=>recorded.push(e);
  accept({...dm,chatId:'outside',senderId:'outside'});
  accept({...group,chatId:'outside@chatroom'});
  accept({...group,senderId:'muted'});
  accept({...dm,serverId:'4'});
  accept({...dm,serverId:'5'});
  if (code.includes('quiet.onQuiet')) {
    quiet.allowed=false;
    accept({...dm,serverId:'6',messageId:'quiet'});
    quiet.allowed=true;
  }
  scheduled.length=recorded.length=0;
  accept(group);
  accept({...group,messageId:'duplicate'});
  accept({...dm,messageId:'private'});
  assert.equal(probes.length,0);
  await tick(1500);
  assert.deepEqual(probes.map(r=>r.chatId),[group.chatId,dm.chatId]);
  accept({...dm,localType:10000,eventType:'revoke',revokedServerId:'123',serverId:'7',messageId:'rev'});
  assert.equal(probes[1].signal.aborted,true);
  assert.equal(probes[0].signal.aborted,false);
  blocked.add(group.senderId);
  await tick(2000);
  assert.equal(probes.length,2);
  assert.equal(loads.length,0);
  assert.deepEqual(scheduled.map(e=>e.chatId),[group.chatId,dm.chatId]);
  assert.deepEqual(scheduled,recorded);
});
