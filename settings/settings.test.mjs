import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, stat, symlink, link, rm, chmod } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { request } from 'node:http';
import { createStore } from './store.mjs';
import { start } from './server.mjs';
import { parse, configure } from './config.mjs';

const token = 'synthetic-token-for-tests';
const seed = 'WECHAT_BRIDGE_TOKEN='+token+'\n';
const evaluate = (patch={},source=seed,confirm=false) =>
  configure(parse(source),'/tmp/test-project',patch,confirm).state;

async function project(t,source) {
  const root = await mkdtemp(fileURLToPath(new URL('../.test-settings-',import.meta.url)));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const file=join(root,'.env');
  if (source!==undefined) await writeFile(file,source,{mode:0o600});
  return {root,file,store:createStore(root)};
}

test('首次读取无副作用，创建文件明确保留安全默认值',async t=>{
  const {root,file,store}=await project(t);
  const {revision,exists,values,errors}=await store.load();
  assert.equal(exists,false);
  assert.equal(values.BACKEND,'mock');
  assert.equal(values.WECHAT_ENABLE_SEND,false);
  assert.equal(values.WECHAT_DRY_RUN,true);
  assert.ok(errors.WECHAT_BRIDGE_TOKEN);
  const body={revision,patch:{WECHAT_BRIDGE_TOKEN:token}};
  assert.deepEqual((await store.check(body)).errors,{});
  assert.deepEqual(await readdir(root),[]);
  const result=await store.save(body);
  assert.equal(result.backedUp,false);
  assert.equal(result.secrets.WECHAT_BRIDGE_TOKEN,true);
  assert.ok(!JSON.stringify(result).includes(token));
  assert.deepEqual(await readdir(root),['.env']);
  const source=await readFile(file,'utf8');
  assert.match(source,/WECHAT_DRY_RUN=true/);
  assert.match(source,/WECHAT_ENABLE_SEND=0/);
  assert.doesNotMatch(source,/ENABLE_TOOLS|TRANSFER|ADMIN_OPS/);
});

test('保留 BOM、CRLF、注释、未知项和旧密钥，备份逐字节一致',async t=>{
  const original='\uFEFF# keep\r\n  export WECHAT_BRIDGE_PORT = 18867   # old\r\n'+
    "OTHER='a#b'\r\nWECHAT_BRIDGE_TOKEN="+token+'\r\nOPENAI_API_KEY="keep-me"# note\r\nLAST=x';
  const {root,file,store}=await project(t,original);
  const prompt='第一行 "引号" \\ #\nWECHAT_ENABLE_SEND=1';
  const {revision}=await store.load();
  const saved=await store.save({revision,patch:{WECHAT_BRIDGE_PORT:19999,
    WECHAT_BRIDGE_TOKEN:'',OPENAI_API_KEY:'',SYSTEM_PROMPT:prompt,WECHAT_ALLOWED_PRIVATE:'one， two,three'}});
  assert.equal(saved.backedUp,true);
  assert.equal(saved.values.SYSTEM_PROMPT,prompt);
  assert.equal(saved.values.WECHAT_ENABLE_SEND,false);
  assert.equal(saved.values.WECHAT_ALLOWED_PRIVATE,'one,two,three');
  const source=await readFile(file,'utf8');
  assert.ok(source.startsWith(original.replace('18867','19999')+'\r\n'));
  assert.doesNotMatch(source,/(?<!\r)\n|^WECHAT_ENABLE_SEND=/m);
  const files=await readdir(root);
  assert.equal(files.length,2);
  const backup=join(root,files.find(s=>/^\.env\.\d+-[a-f0-9]+\.bak$/.test(s)));
  assert.equal(await readFile(backup,'utf8'),original);
  if (process.getuid) for (const path of [file,backup]) assert.equal((await stat(path)).mode&0o777,0o600);
  const cleared=await store.save({revision:saved.revision,patch:{OPENAI_API_KEY:null}});
  assert.equal(cleared.secrets.OPENAI_API_KEY,false);
  assert.match(await readFile(file,'utf8'),/OPENAI_API_KEY="" # note/);
  const replaced=await store.save({revision:cleared.revision,patch:{OPENAI_API_KEY:'new-key#value'}});
  assert.equal(replaced.secrets.OPENAI_API_KEY,true);
  assert.ok(!JSON.stringify(replaced).includes('new-key#value'));
  assert.match(await readFile(file,'utf8'),/OPENAI_API_KEY="new-key#value" # note/);
});

test('仅返回凭据存在标志，过滤混入普通字段的认证信息和私钥',()=>{
  const reused=evaluate({},seed+'SILICONFLOW_API_KEY='+token);
  assert.ok(reused.errors.WECHAT_BRIDGE_TOKEN);
  assert.equal(reused.values.SILICONFLOW_API_KEY,undefined);
  const state=evaluate({},seed+'SILICONFLOW_API_KEY=unknown-credential\nOPENAI_API_KEY=known-credential\n'+
    'AGY_SSH_KEY=/home/demo/.ssh/id_hidden\nSYSTEM_PROMPT="use unknown-credential"\n'+
    'OPENAI_BASE_URL=https://user:embedded-secret@example.invalid\nWECHAT_SELF_NAMES=-----BEGIN RSA PRIVATE KEY-----\n');
  assert.doesNotMatch(JSON.stringify(state),/synthetic-token|unknown-credential|known-credential|id_hidden|embedded-secret|BEGIN RSA/);
  assert.equal(state.secrets.AGY_SSH_KEY,true);
  assert.equal(state.values.OPENAI_API_KEY,undefined);
  assert.equal(state.values.SYSTEM_PROMPT,'');
  assert.equal(state.values.OPENAI_BASE_URL,'');
  assert.ok(evaluate({AGY_SSH_KEY:'-----BEGIN PRIVATE KEY-----'}).errors.AGY_SSH_KEY);
  assert.ok(evaluate({WECHAT_BRIDGE_TOKEN:null,WECHAT_ENABLE_SEND:true},seed,true).errors.WECHAT_BRIDGE_TOKEN);
});

test('仅准入已定义键，阻止换行、类型混淆、通配符与不受信任的解释器',()=>{
  for (const key of ['__proto__','constructor','AGY_BIN','NODE_OPTIONS','WECHAT_ENABLE_TRANSFER',
    'WECHAT_ENABLE_TOOLS','AGY_ADMIN_OPS','WECHAT_ENV_PATH','SESSION_STORE_PATH','AGY_TIMEOUT_MS'])
    assert.throws(()=>evaluate({[key]:'anything'}),{status:400});
  for (const [key,v] of [
    ['WECHAT_BRIDGE_TOKEN','x\nOTHER=1'],['WECHAT_BRIDGE_TOKEN','bad key'],['OPENAI_MODEL','a\rB=1'],
    ['WECHAT_SELF_NAMES','a\u2028b'],['WECHAT_ALLOWED_PRIVATE','one， * '],['WECHAT_ALLOWED_GROUPS','a\nOTHER=x'],
    ['WECHAT_DB_DIR','/data/../private'],['DSH_PYTHON','/bin/sh'],['AGY_SSH_USER','-option'],
    ['AGY_SSH_KEY','/tmp/key'],['AGY_REMOTE_CWD','/a;who'],['WECHAT_ENABLE_SEND','true'],
    ['BACKEND','unknown'],['BACKEND',{}],['WECHAT_DRIVER_PORT',0],['WECHAT_BRIDGE_PORT',65536],
    ['WECHAT_BRIDGE_PORT',1.5],['MAX_CONCURRENCY',0],['MODEL_TIMEOUT_MS',2147483648],
    ['GROUP_MAX_BUBBLES',0],['GROUP_REPLY_COOLDOWN_SEC',-1],['WECHAT_DRIVER_PORT',null],
    ['AGY_SSH_HOST','bad..example'],['AGY_SSH_HOST','-host'],['WECHAT_BRIDGE_HOST','0.0.0.0']
  ]) assert.ok(evaluate({[key]:v}).errors[key],key);
});

test('限制回环监听与服务地址，拒绝非本机明文、异常主机、凭据和查询',()=>{
  for (const url of ['http://remote.invalid','file:///tmp','https://bad..host','http://127.1',
    'https://user:pass@test.invalid','https://example.invalid?q=1','https://example.invalid/#x',
    'https://example.invalid:0','https://example.invalid:99999','http://localhost\\@other.invalid'])
    assert.ok(evaluate({WECHAT_DRIVER_URL:url}).errors.WECHAT_DRIVER_URL,url);
  for (const url of ['http://[::1]:18866','https://service.example.invalid/v1','http://localhost:18866'])
    assert.deepEqual(evaluate({WECHAT_DRIVER_URL:url,WECHAT_BRIDGE_HOST:'::1'}).errors,{});
});

test('后端枚举、条件必填、旧 AGY 超时和视频默认值',()=>{
  const valid={
    mock:{},
    agy:{AGY_SSH_HOST:'local.example.invalid',AGY_SSH_USER:'demo',AGY_REMOTE_CWD:'/srv/work'},
    openai:{OPENAI_BASE_URL:'https://example.invalid/v1',OPENAI_MODEL:'foo/bar:latest'},
    dsh:{DSH_PYTHON:'/usr/bin/python3',DSH_API_KEY:'dsh-test-key'},
    astrbot:{ASTRBOT_API_KEY:'astr-test-key',ASTRBOT_CONFIG_ID:'demo',ASTRBOT_TEXT_ONLY_CONFIRMED:true},
    maibot:{MAIBOT_SECRET:'z'.repeat(32),MAIBOT_TEXT_ONLY_CONFIRMED:true}
  };
  const initial=evaluate();
  assert.deepEqual(Object.values(initial.pages).map(([name])=>name),
    ['连接设置','微信驱动','消息发送','会话白名单','群聊限制','视频加载','模型后端']);
  assert.equal(initial.values.WECHAT_VIDEO_PRELOAD_PRIVATE,true);
  assert.equal(initial.values.WECHAT_VIDEO_NAVIGATE,false);
  assert.deepEqual(Object.keys(initial.backends),Object.keys(valid));
  for (const [BACKEND,patch] of Object.entries(valid)) {
    assert.deepEqual(evaluate({BACKEND,...patch}).errors,{},BACKEND);
    if (BACKEND!=='mock') assert.ok(Object.keys(evaluate({BACKEND}).errors).length);
  }
  assert.equal(evaluate({BACKEND:'agy'},seed+'AGY_TIMEOUT_MS=6543').values.MODEL_TIMEOUT_MS,6543);
  assert.equal(initial.values.WECHAT_AUTO_LOAD_VIDEO,false);
  assert.equal(initial.values.WECHAT_VIDEO_PRELOAD_GROUP,true);
  assert.equal(initial.values.WECHAT_VIDEO_HISTORY,false);
  assert.equal(initial.values.WECHAT_VIDEO_ALLOW_CLICK,true);
  assert.deepEqual(evaluate({WECHAT_AUTO_LOAD_VIDEO:true,WECHAT_VIDEO_HISTORY:true,
    WECHAT_VIDEO_PRELOAD_GROUP:false,WECHAT_VIDEO_ALLOW_CLICK:true},seed,true).errors,{});
});

test('放宽发送需确认，已有高权限组合不能隐式启用',()=>{
  assert.ok(evaluate({WECHAT_ENABLE_SEND:true}).errors.WECHAT_ENABLE_SEND);
  assert.ok(evaluate({WECHAT_DRY_RUN:false}).errors.WECHAT_DRY_RUN);
  assert.deepEqual(evaluate({WECHAT_ENABLE_SEND:true},seed,true).errors,{});
  assert.ok(evaluate({WECHAT_ENABLE_SEND:true},seed+'WECHAT_ENABLE_TRANSFER=yes',true).errors.WECHAT_ENABLE_SEND);
  assert.ok(evaluate({BACKEND:'agy'},seed+'WECHAT_ENABLE_TOOLS=1\nAGY_ADMIN_OPS=1').errors.BACKEND);
});

test('群文件不得突破现有上限，视频偏好首次保存补全默认值且保留已有选择',async t=>{
  assert.ok(evaluate({GROUP_MAX_FILE_MB:201}).errors.GROUP_MAX_FILE_MB);
  assert.ok(evaluate({GROUP_MAX_FILE_MB:31},seed+'APPROVED_MAX_FILE_MB=30').errors.GROUP_MAX_FILE_MB);
  assert.throws(()=>evaluate({APPROVED_MAX_FILE_MB:300}),{status:400});
  const {store,file}=await project(t,seed+'WECHAT_VIDEO_HISTORY=1');
  const {revision}=await store.load();
  await store.save({revision,confirm:true,patch:{WECHAT_AUTO_LOAD_VIDEO:true}});
  const text=await readFile(file,'utf8');
  for (const line of ['WECHAT_AUTO_LOAD_VIDEO=1','WECHAT_VIDEO_HISTORY=1',
    'WECHAT_VIDEO_PRELOAD_GROUP=1','WECHAT_VIDEO_PRELOAD_PRIVATE=1','WECHAT_VIDEO_ALLOW_CLICK=1','WECHAT_VIDEO_NAVIGATE=0']) assert.ok(text.split('\n').includes(line));
});

test('并发保存、外部修改与已有锁不会覆盖磁盘内容',async t=>{
  const {root,file,store}=await project(t,seed);
  const {revision}=await store.load();
  const result=await Promise.allSettled([11,12].map(n=>store.save({revision,patch:{GROUP_MAX_REPLIES_PER_HOUR:n}})));
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(result.find(r=>r.status==='rejected').reason.status,409);
  const next=await store.load();
  const body={revision:next.revision,patch:{MAX_CONCURRENCY:2}};
  await writeFile(file,seed+'# external');
  await assert.rejects(store.save(body),{status:409});
  await assert.rejects(store.check(body),{status:409});
  await writeFile(file+'.settings.lock','other');
  await assert.rejects(store.save({...body,revision:(await store.load()).revision}),{status:409});
  assert.equal(await readFile(file+'.settings.lock','utf8'),'other');
  assert.equal(await readFile(file,'utf8'),seed+'# external');
  assert.equal((await readdir(root)).filter(n=>n.endsWith('.bak')).length,1);
});

test('无效输入不会改写文件或留下临时文件',async t=>{
  const {root,file,store}=await project(t,seed);
  const {revision}=await store.load();
  assert.ok((await store.save({revision,patch:{WECHAT_BRIDGE_PORT:'no'}})).rejected);
  await assert.rejects(store.save({revision,patch:{WECHAT_BRIDGE_TOKEN:''}}),{status:400});
  assert.equal(await readFile(file,'utf8'),seed);
  for (const bad of [seed+seed,'KEY="unfinished',seed+'X=\0',Buffer.from([255]),'x'.repeat(1024*1024+1)]) {
    await writeFile(file,bad);
    await assert.rejects(store.load(),{status:422});
  }
  assert.deepEqual(await readdir(root),['.env']);
});

test('拒绝硬链接',async t=>{
  const {root,file,store}=await project(t,seed);
  await link(file,join(root,'duplicate'));
  await assert.rejects(store.load(),{status:422});
});

test('Linux 文件权限、软链接和不安全项目目录',{skip:process.platform!=='linux'},async t=>{
  const {root,file,store}=await project(t,seed);
  await chmod(file,0o644);
  const view=await store.load();
  assert.ok(view.warnings.length);
  await store.save({revision:view.revision,patch:{WECHAT_BRIDGE_PORT:1234}});
  assert.equal((await stat(file)).mode&0o777,0o600);
  await chmod(root,0o777);
  await assert.rejects(store.load(),{status:422});
  const other=await project(t);
  await symlink(file,other.file);
  await assert.rejects(other.store.load(),{status:422});
});

async function localServer(t) {
  const {root,file}=await project(t,seed+'OPENAI_API_KEY=synthetic-openai\nOTHER=unknown-value\n');
  const {server,url}=await start(root);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const endpoint=new URL(url);
  assert.equal(server.address().address,'127.0.0.1');
  assert.match(endpoint.hash,/^#[a-f0-9]{64}$/);
  const headers={
    Host:endpoint.host,Origin:endpoint.origin,Authorization:'Bearer '+endpoint.hash.slice(1),
    'Content-Type':'application/json','Sec-Fetch-Site':'same-origin'
  };
  function call(path,body={},override={},method='POST') {
    return new Promise((resolve,reject)=>{
      const actual={...headers,...override};
      for (const k in actual) if (actual[k]===null) delete actual[k];
      const req=request({host:'127.0.0.1',port:endpoint.port,path,method,headers:actual,agent:false},res=>{
        let data='';
        res.setEncoding('utf8');
        res.on('data',chunk=>{data+=chunk;});
        res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data}));
      });
      req.on('error',reject);
      req.end(method==='GET'?undefined:typeof body==='string'?body:JSON.stringify(body));
    });
  }
  return {call,file};
}

test('回环服务拒绝未授权、跨站、伪造 Host 和任意静态文件请求',async t=>{
  const {call}=await localServer(t);
  for (const header of [{Host:'attacker.invalid'},{Origin:null},{Origin:'null'},
    {Origin:'https://attacker.invalid'},{Authorization:null},{Authorization:'Bearer '+'0'.repeat(64)},
    {'Sec-Fetch-Site':'cross-site'}]) {
    const res=await call('/api/load',{},header);
    assert.equal(res.status,403);
    assert.doesNotMatch(res.data,/synthetic|unknown-value/);
  }
  for (const path of ['/.env','/../.env','/app.js?x=1','/server.mjs','/api/load','/api/save'])
    assert.equal((await call(path,{},{} ,'GET')).status,404);
  assert.equal((await call('/api/probe')).status,404);
  for (const path of ['/','/app.js','/style.css']) {
    const res=await call(path,{},{Authorization:null,Origin:null},'GET');
    assert.equal(res.status,200);
    if (path==='/') {
      assert.match(res.data,/lang="zh-CN"/);
      assert.match(res.data,/src="\/app.js"/);
      assert.match(res.data,/保存设置/);
    }
    assert.equal(res.headers['cache-control'],'no-store');
    assert.match(res.headers['content-security-policy'],/frame-ancestors 'none'/);
    assert.equal(res.headers['referrer-policy'],'no-referrer');
    assert.doesNotMatch(res.data,/synthetic|unknown-value/);
  }
});

test('接口只接受限定 JSON，校验不写盘，保存后旧版本冲突且响应无密钥',async t=>{
  const {call,file}=await localServer(t);
  assert.equal((await call('/api/load',{}, {'Content-Type':'text/plain'})).status,400);
  for (const invalid of ['{','[]','null',{path:'.env'}])
    assert.equal((await call('/api/load',invalid)).status,400);
  assert.equal((await call('/api/save','x'.repeat(262145))).status,413);
  const loaded=await call('/api/load');
  assert.equal(loaded.status,200);
  const {revision}=JSON.parse(loaded.data);
  for (const invalid of [{revision,patch:[]},{revision,patch:{},path:'test'},
    {revision,patch:{},confirm:1},{revision,patch:{NODE_OPTIONS:'-v'}}])
    assert.equal((await call('/api/save',invalid)).status,400);
  const wrong=await call('/api/save',{revision,patch:{OPENAI_API_KEY:'synthetic\nX=1'}});
  assert.equal(wrong.status,422);
  const risk={revision,patch:{WECHAT_ENABLE_SEND:true}};
  const preview=JSON.parse((await call('/api/check',risk)).data);
  assert.deepEqual(preview.errors,{});
  assert.ok(preview.warnings.length);
  assert.equal((await call('/api/save',risk)).status,422);
  const body={revision,patch:{OPENAI_API_KEY:'replacement-key',WECHAT_DRIVER_PORT:18080}};
  const checked=await call('/api/check',body);
  assert.equal(checked.status,200);
  assert.match(await readFile(file,'utf8'),/synthetic-openai/);
  const saved=await call('/api/save',body);
  assert.equal(saved.status,200);
  assert.match(await readFile(file,'utf8'),/OPENAI_API_KEY=replacement-key/);
  const stale=await call('/api/save',body);
  assert.equal(stale.status,409);
  for (const res of [loaded,wrong,checked,saved,stale])
    assert.doesNotMatch(res.data,/synthetic|unknown-value|replacement-key/);
});

import { loadEnvFile, loadConfig } from '../bridge/src/config.mjs';
import { backendNames } from '../bridge/src/backends/registry.mjs';
import { driverEnv } from '../start-driver.mjs';
import { updateEnvKey } from '../bridge/src/commands.mjs';

test('改向已有凭据需确认，工具和支付环境不得在设置页更换授权对象',async t=>{
  const {store,file}=await project(t,seed);
  const {revision}=await store.load();
  const patch={WECHAT_DRIVER_URL:'https://driver.invalid'};
  assert.ok((await store.save({revision,patch})).errors.WECHAT_DRIVER_URL);
  assert.equal(await readFile(file,'utf8'),seed);
  assert.deepEqual((await store.save({revision,patch,confirm:true})).errors,{});
  for (const key of ['WECHAT_ENABLE_TRANSFER','WECHAT_ENABLE_TOOLS'])
    assert.ok(evaluate({WECHAT_ALLOWED_PRIVATE:'someone'},seed+key+'=1',true).errors.WECHAT_ALLOWED_PRIVATE);
  assert.ok(evaluate({AGY_ENABLE_MEDIA:true}).errors.AGY_ENABLE_MEDIA);
  assert.ok(evaluate({WECHAT_ALLOWED_GROUPS:'private'}).errors.WECHAT_ALLOWED_GROUPS);
  assert.ok(evaluate({WECHAT_ALLOWED_PRIVATE:'group@chatroom'}).errors.WECHAT_ALLOWED_PRIVATE);
});

test('聊天命令共用保存锁，保留备份和未知项，并使旧草稿失效',async t=>{
  const before='\uFEFF'+seed+'OTHER=unknown\n';
  const {store,file,root}=await project(t,before);
  const {revision}=await store.load();
  updateEnvKey(file,'HEARTFLOW_ENABLED','false');
  assert.ok((await readFile(file,'utf8')).startsWith(before));
  const backup=(await readdir(root)).find(name=>name.endsWith('.bak'));
  assert.equal(await readFile(join(root,backup),'utf8'),before);
  await assert.rejects(store.save({revision,patch:{MAX_CONCURRENCY:4}}),{status:409});
  await writeFile(file+'.settings.lock','held');
  assert.throws(()=>updateEnvKey(file,'HEARTFLOW_ENABLED','true'),{code:'EEXIST'});
  assert.equal(await readFile(file+'.settings.lock','utf8'),'held');
  delete process.env.HEARTFLOW_ENABLED;
});

test('六个后端逐个保存，读取真实配置并隔离驱动环境',async t=>{
  const {store,file}=await project(t,seed+'WECHAT_ENABLE_TRANSFER=0\nOTHER=untouched\n');
  const patches={
    mock:{WECHAT_DB_DIR:'/fixture/db',WECHAT_SELF_WXID:'synthetic',
      WECHAT_VIDEO_NAVIGATE:true,WECHAT_VIDEO_ALLOW_CLICK:false,WECHAT_VIDEO_PRELOAD_PRIVATE:false,
      WECHAT_DRIVER_ALLOWED_CHATS:'one，two',GROUP_REPLY_LIMIT_ENABLED:true},
    agy:{AGY_SSH_HOST:'example.invalid',AGY_SSH_USER:'bot',AGY_REMOTE_CWD:'/opt/work',
      AGY_SSH_KNOWN_HOSTS:'/home/demo/.ssh/known_hosts',AGY_MODEL:'demo',AGY_ENABLE_MEDIA:true},
    openai:{OPENAI_BASE_URL:'http://localhost:9001/v1',OPENAI_MODEL:'model',OPENAI_API_KEY:'mock-key'},
    dsh:{DSH_API_KEY:'demo-dsh-key',DSH_PYTHON:'/usr/bin/python3',DSH_BASE_URL:'http://localhost:9080'},
    maibot:{MAIBOT_SECRET:'x'.repeat(32),MAIBOT_TEXT_ONLY_CONFIRMED:true,MAIBOT_SOCKET:'demo-mai'},
    astrbot:{ASTRBOT_API_KEY:'demo-astr-key',ASTRBOT_CONFIG_ID:'test',ASTRBOT_TEXT_ONLY_CONFIRMED:true,
      PLATFORM_INCLUDE_SUMMARY:true}
  };
  assert.deepEqual(Object.keys(patches).sort(),[...backendNames].sort());
  for (const [BACKEND,patch] of Object.entries(patches)) {
    const {revision}=await store.load();
    const saved=await store.save({revision,patch:{BACKEND,...patch},confirm:true});
    assert.deepEqual(saved.errors,{});
    assert.doesNotMatch(JSON.stringify(saved),/mock-key|demo-dsh-key|demo-astr-key|x{32}|known_hosts/);
    const env=Object.create(null);
    loadEnvFile(file,env);
    const cfg=loadConfig(env);
    assert.equal(cfg.backend,BACKEND);
    assert.equal(cfg.groupReplyLimitEnabled,true);
    assert.equal(cfg.sendEnabled,false);
    assert.equal(env.OTHER,'untouched');
    if (BACKEND==='agy') assert.equal(cfg.agySshKnownHosts,patch.AGY_SSH_KNOWN_HOSTS);
    assert.equal(cfg.agyMedia,BACKEND==='agy');
    if (BACKEND==='dsh') {
      assert.equal(cfg.model,'deepseek-flash');
      assert.equal(cfg.backendSettings.dsh.baseUrl,patch.DSH_BASE_URL);
    }
    if (BACKEND==='maibot') assert.equal(cfg.backendSettings.maibot.socket,patch.MAIBOT_SOCKET);
    if (BACKEND==='astrbot') assert.equal(cfg.includeSummary,true);
  }
  const env=driverEnv(file,{WECHAT_DRIVER_PORT:'17888',WECHAT_ENABLE_TRANSFER:'1',MAIBOT_SECRET:'ignored'});
  assert.equal(env.WECHAT_DRIVER_PORT,'17888');
  assert.equal(env.WECHAT_DRIVER_ALLOWED_CHATS,'one,two');
  assert.equal(env.WECHAT_VIDEO_NAVIGATE,'1');
  assert.equal(env.WECHAT_AUTO_LOAD_VIDEO,'0');
  assert.equal(env.WECHAT_VIDEO_ALLOW_CLICK,'0');
  assert.ok(Object.keys(env).every(key=>key.startsWith('WECHAT_') && !/PRELOAD|TRANSFER/.test(key)));
  assert.throws(()=>driverEnv(file,{WECHAT_VIDEO_NAVIGATE:'true'}),/WECHAT_VIDEO_NAVIGATE/);
});

test('视频严格 0/1，导航、平台摘要需要确认，拒绝错键和认证值复用',()=>{
  for(const key of Object.keys(evaluate().fields).filter(k=>k.includes('VIDEO'))) {
    assert.ok(evaluate({},seed+key+'=true').errors[key]);
    assert.equal(evaluate({},seed+key+'=0').values[key],false);
    assert.equal(evaluate({},seed+key+'=1').values[key],true);
    assert.ok(evaluate({[key]:true}).errors[key]);
  }
  assert.ok(evaluate({PLATFORM_INCLUDE_SUMMARY:true}).errors.PLATFORM_INCLUDE_SUMMARY);
  for (const [k,v] of [['MAIBOT_SECRET','x'.repeat(31)],['MAIBOT_SECRET','x'.repeat(129)],
      ['MAIBOT_SOCKET','bad/name'],['ASTRBOT_API_KEY',token],['AGY_SSH_KNOWN_HOSTS','/tmp/bad']])
    assert.ok(evaluate({[k]:v}).errors[k]);
  for(const k of ['MAIBOT_URL','WECHAT_ADMIN_WXIDS','WECHAT_TRANSFER_SENDERS'])
    assert.throws(()=>evaluate({[k]:'any'}),{status:400});
  assert.ok(evaluate().python.includes('/tmp/test-project/.venv/dsh/bin/python') || process.platform==='win32');
});
