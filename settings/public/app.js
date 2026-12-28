const $ = selector => document.querySelector(selector);
let token = location.hash.slice(1);
history.replaceState(null,'','/');
const paths = {
  chats:'M13.7 14.3c-1.8 0-3.4.6-4.3 1.6a9 9 0 0 1-2-.3L4 17l.7-2.8C3 13.1 2 11.4 2 9.5 2 5.9 5.6 3 10 3s8 2.9 8 6.5M7.3 8.5h.1m4.8 0h.1 M22 15c0 1.5-.8 2.9-2.1 3.8l.6 2.2-2.8-1.1-2.1.3c-3.5 0-6.4-2.3-6.4-5.2s2.9-5.2 6.4-5.2S22 12.1 22 15ZM13.5 14h.1m4 0h.1',
  lock:'M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3m-5 4v3',
  link:'M10 13a5 5 0 0 0 7.1 0l3-3A5 5 0 0 0 13 2.9l-1.7 1.7M14 11a5 5 0 0 0-7.1 0l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7',
  monitor:'M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2Zm8 14v4m-4 0h8',
  send:'M21 3 3 10l7.3 3.7L14 21l7-18Zm0 0L10.3 13.7',
  users:'M2 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2M9 3a4 4 0 1 0 .01 8A4 4 0 0 0 9 3Zm7 0a4 4 0 0 1 0 8m2 3q4 1 4 5v1',
  sliders:'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4v4h4V4H7Zm6 6v4h4v-4h-4Zm-6 6v4h4v-4H7Z',
  video:'M4 5h10q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2Zm12 5 6-4v12l-6-4',
  box:'M12 2 3 7v10l9 5 9-5V7L12 2ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
  server:'M5 3h14q2 0 2 2v4q0 2-2 2H5q-2 0-2-2V5q0-2 2-2Zm0 10h14q2 0 2 2v4q0 2-2 2H5q-2 0-2-2v-4q0-2 2-2ZM7 7h.3M7 17h.3',
  key:'M14 14a6 6 0 1 0-4-4l-8 8v4h5v-3h3v-2l4-3Zm2.5-7.5.1.1',
  at:'M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm0-4v6a3 3 0 0 0 6 0v-2a10 10 0 1 0-4 8',
  clock:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 6v6l4 2',
  settings:'M10 2h4l.7 2.4 2.4 1.4 2.5-.5 2 3.4-1.7 1.9v2.8l1.7 1.9-2 3.4-2.5-.5-2.4 1.4L14 22h-4l-.7-2.4-2.4-1.4-2.5.5-2-3.4 1.7-1.9v-2.8L2.4 8.7l2-3.4 2.5.5 2.4-1.4L10 2Zm5.5 10a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z',
  right:'m9 6 6 6-6 6',
  file:'M5 2h9l5 5v15H5ZM14 2v6h5M9 12h6m-6 4h4',
  checkFile:'M5 2h9l5 5v15H5ZM14 2v6h5M9 15l2 2 4-5',
  reload:'M3 11a9 9 0 1 1 2 7M3 5v6h6',
  undo:'M3 5v6h6m-6 0 4-4a8 8 0 1 1 0 11',
  save:'M3 4q0-1 1-1h12l5 5v12q0 1-1 1H4q-1 0-1-1ZM8 3v6h7V3M7 21v-8h10v8',
  arrow:'M3 8h18l-4-4m4 12H3l4 4',
  info:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM12 11v6m0-10v.3',
  ok:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM8 12l3 3 5-6',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  const path = document.createElementNS(svg.namespaceURI,'path');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  path.setAttribute('d',paths[name]);
  svg.append(path);
  return svg;
}
function el(tag,cls='',text='') {
  const node=document.createElement(tag);
  node.className=cls;
  node.textContent=text;
  return node;
}
function button(cls,text,fn) {
  const b=el('button',cls,text);
  b.onclick=fn;
  return b;
}
document.querySelectorAll('[data-icon]').forEach(node=>node.append(icon(node.dataset.icon)));

let data, page='connect', patch={}, busy=false, issues={};
function baseline(key) {
  if (key==='MODEL_TIMEOUT_MS' && Object.hasOwn(data.timeouts,'agy'))
    return current('BACKEND')==='agy' ? data.timeouts.agy : data.timeouts.default;
  return data.values[key];
}
const current = key => Object.hasOwn(patch,key) ? patch[key] : baseline(key);
const changed = () => Object.keys(patch);
const risky = () => patch.WECHAT_ENABLE_SEND===true || patch.WECHAT_DRY_RUN===false ||
  changed().some(key=>['url','socket','host','python','backend'].includes(data.fields[key].type) ||
    (current('WECHAT_ENABLE_SEND') && ['access','driver','send','connect'].includes(data.fields[key].page)) ||
    (patch[key]===true && (data.fields[key].page==='video' || key==='PLATFORM_INCLUDE_SUMMARY' || key==='AGY_ENABLE_MEDIA')));

function status() {
  const count=changed().length;
  const dirty=$('#dirty');
  dirty.textContent=count ? count+' 项未保存' : data ? '无未保存更改' : '尚未读取';
  dirty.classList.toggle('changed',!!count);
  dirty.prepend(icon(count || !data?'info':'ok'));
  $('#reset').disabled=$('#save').disabled=busy || !count;
  $('#check').disabled=busy || !data;
  $('#reload').disabled=busy || !token;
  $('#panel').inert=busy;
  for (const node of document.querySelectorAll('nav button')) {
    const selected=node.dataset.page===page;
    if (selected) node.setAttribute('aria-current','page');
    else node.removeAttribute('aria-current');
    node.classList.toggle('modified',changed().some(key=>data.fields[key].page===node.dataset.page));
  }
}
function navigation() {
  $('nav').replaceChildren();
  for (const [id,[label,,symbol]] of Object.entries(data.pages)) {
    const group={connect:'基础设置',send:'消息与会话',model:'模型服务'}[id];
    if (group) $('nav').append(el('small','group',group));
    const node=button('',label,()=>navigate(id));
    node.prepend(icon(symbol));
    node.dataset.page=id;
    $('nav').append(node);
  }
}
function navigate(id,key) {
  const backend=key && data.fields[key].backend;
  if (backend && backend!==current('BACKEND')) {
    if (!confirm('此项属于 '+data.backends[backend][0]+'，切换到该后端编辑吗？保存前请核对最终选择。')) return;
    if (data.values.BACKEND===backend) delete patch.BACKEND;
    else patch.BACKEND=backend;
  }
  page=id;
  render();
  const nav=$('nav [aria-current]');
  $('nav').scrollLeft=nav.offsetLeft-$('nav').offsetLeft-16;
  window.scrollTo(0,0);
  $('#content').focus({preventScroll:true});
  if (key) {
    const field=document.getElementById(key);
    if (field) { field.focus({preventScroll:true}); field.scrollIntoView({block:'center'}); }
  }
}

function message(text='',kind='',details={},warnings=[]) {
  const box=$('#notice');
  box.replaceChildren();
  if (!text) return;
  box.className=kind;
  const title=el('strong','',text);
  title.prepend(icon(kind==='good'?'ok':'info'));
  box.append(title);
  for (const [key,problem] of Object.entries(details)) {
    const f=data.fields[key];
    const name=f.backend ? data.backends[f.backend][0] : data.pages[f.page][0];
    box.append(button('issue',name+' · '+f.label+' — '+problem,()=>navigate(f.page,key)));
  }
  for (const note of warnings) box.append(el('p','',note));
}
function hint(text,cls='') {
  const line=el('div','hint '+cls);
  line.append(icon('info'),el('span','',text));
  return line;
}
function diagram() {
  const line=el('div','diagram');
  line.setAttribute('aria-label','配置关系预览，无在线检测');
  for (const [id,label,symbol] of [['driver','微信驱动','chats'],['bridge','桥接服务','server'],['backend','模型后端','box']]) {
    if (line.childElementCount) {
      const rail=el('span','rail');
      rail.append(icon('arrow'));
      line.append(rail);
    }
    const node=el('div','node '+id), tile=el('span','tile'), desc=el('div');
    tile.append(icon(symbol));
    desc.append(el('b','',label),el('small'));
    node.append(tile,desc);
    line.append(node);
  }
  return line;
}
function preview() {
  if ($('.diagram')) {
    let host='未填写';
    try { host=new URL(current('WECHAT_DRIVER_URL')).host || '请检查地址'; } catch { host='请检查地址'; }
    $('.driver small').textContent=host;
    const addr=current('WECHAT_BRIDGE_HOST');
    $('.bridge small').textContent=addr ? (addr==='::1'?'[::1]':addr)+':'+(current('WECHAT_BRIDGE_PORT')||'—') : '待设置';
    $('.backend small').textContent=data.backends[current('BACKEND')]?.[0] || '待设置';
  }
  if ($('#sendNote')) {
    const send=current('WECHAT_ENABLE_SEND'), dry=current('WECHAT_DRY_RUN');
    $('#sendNote').replaceChildren(hint(!send?'桥接发送权限关闭。':dry?'桥接允许发送，驱动配置为模拟。':'此组合可能产生真实发送，请核对权限与名单。',send&&!dry?'warn':''));
  }
  if ($('#videoNote')) $('#videoNote').textContent=current('WECHAT_AUTO_LOAD_VIDEO')?'已允许驱动加载，仍需满足发送、会话和点击条件。':'自带驱动不操作桌面，已开启的后台检查仍会查询缓存。';
}
function edit(key,value) {
  const f=data.fields[key];
  if (f.type==='int' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) value=Number(value);
  if ((f.type==='secret' ? value==='' : value===baseline(key)) && !data.hidden.includes(key)) delete patch[key];
  else patch[key]=value;
  delete issues[key];
  const field=document.getElementById(key);
  field.removeAttribute('aria-invalid');
  document.getElementById(key+'-error').textContent='';
  message();
  status();
  preview();
}
function fieldRow(key) {
  const f=data.fields[key], v=current(key), secret=f.type==='secret', toggle=f.type==='bool';
  const row=el('div','field'+(f.wide || secret || toggle?' wide':'')+(toggle?' toggle':''));
  const label=el('label','',f.label);
  label.htmlFor=key;
  label.title=key;
  if (f.required) label.append(el('span','required',' *'));
  if (secret) label.append(el('small','badge'+(data.secrets[key]?' set':''),data.secrets[key]?'已设置':'未设置'));
  const hint=el('p','help',f.hint), error=el('p','error',issues[key] || '');
  hint.id=key+'-hint'; error.id=key+'-error';
  if (data.hidden.includes(key)) hint.append(' 原值格式异常，已隐藏，请重新填写。');
  const wrap=el('div','control');
  let input;
  if (f.choices || f.type==='python') {
    input=el('select');
    const choices=f.choices || [...new Set([...data.python,...(v?[v]:[])])];
    if (!choices.includes(v)) input.add(new Option('请选择',''));
    for (const item of choices) input.add(new Option(f.type==='backend' ? data.backends[item][0]+'  ·  '+item : item,item));
    input.value=v;
    input.onchange=()=>{
      edit(key,input.value);
      if (key==='BACKEND') { render(); $('#BACKEND').focus({preventScroll:true}); }
    };
    if (f.type==='backend') hint.textContent=data.backends[v]?.[1] || '请选择后端。';
  } else if (toggle) {
    input=el('input','switch');
    input.type='checkbox';
    input.setAttribute('role','switch');
    input.checked=v===true;
    input.onchange=()=>edit(key,input.checked);
  } else {
    const multiline=['prompt','list'].includes(f.type);
    input=el(multiline?'textarea':'input');
    if (multiline) input.rows=3;
    if (secret) input.type='password';
    if (f.type==='int') input.inputMode='numeric';
    input.maxLength=f.maxLength;
    input.autocomplete=secret?'new-password':'off';
    input.spellcheck=false;
    input.placeholder=secret?(data.secrets[key]?'留空保留原值，输入新值替换':'请输入新值'):f.placeholder || '';
    input.value=secret?(patch[key]||''):v;
    input.oninput=()=>edit(key,f.type==='list'?input.value.replace(/\n/g,','):input.value);
  }
  input.id=key;
  input.setAttribute('aria-describedby',hint.id+' '+error.id);
  if (issues[key]) input.setAttribute('aria-invalid','true');
  if (f.required) input.setAttribute('aria-required','true');
  wrap.append(input);
  if (f.unit) wrap.append(el('span','unit',f.unit));
  if (secret && data.secrets[key]) {
    const clear=button('clear','',()=>{
      edit(key,patch[key]===null?'':null);
      refresh();
      clear.focus();
    });
    function refresh() {
      const remove=patch[key]===null;
      clear.textContent=remove?'取消清除':'清除';
      clear.setAttribute('aria-label',clear.textContent+f.label);
      input.disabled=remove;
      if (remove) input.value='';
      input.placeholder=remove?'保存时将清除原值':'留空保留原值，输入新值替换';
    }
    refresh();
    wrap.append(clear);
  }
  row.append(label,wrap,hint,error);
  return row;
}
function render() {
  const [label,sub]=data.pages[page];
  $('#current').textContent=$('h1').textContent=label;
  document.title=label+' · 微信桥接';
  $('#subtitle').textContent=sub;
  const panel=$('#panel');
  panel.replaceChildren();
  if (page==='connect') panel.append(diagram());
  if (['driver','video','send'].includes(page)) panel.append(hint('保存后分别重启。桥接用 node start.mjs，自带 Linux 驱动用 node start-driver.mjs，启动器仅传入驱动所需字段。'));
  if (page==='send') { const note=el('div'); note.id='sendNote'; panel.append(note); }
  if (page==='access') panel.append(hint('仅填写已授权的精确 ID。此处不支持新增 * 全部放行。'));
  for (const section of data.sections) {
    if (section.page!==page || section.backend && section.backend!==current('BACKEND')) continue;
    const card=el('section'), head=el('h2','',section.title), grid=el('div','grid');
    head.prepend(icon(section.icon));
    for (const key of section.keys) {
      if (key==='WECHAT_VIDEO_HISTORY') {
        const note=el('p','wide minor'); note.id='videoNote'; grid.append(note);
      }
      grid.append(fieldRow(key));
    }
    card.append(head,grid);
    panel.append(card);
  }
  if (page==='video') panel.append(hint('优先检查缓存。关闭群聊预加载不影响私聊或明确请求；要禁止所有视频点击，请关闭「允许请求点击」。专用导航可能切换会话并改变未读状态。','warn'));
  if (page==='model' && current('BACKEND')==='agy') panel.append(hint('可执行文件 AGY_BIN、远端设置 AGY_SETTINGS、服务目录及管理权限由部署者在页面外维护。'));
  status();
  preview();
}

async function request(op) {
  if (busy || !token) return;
  const save=op==='save', load=op==='load';
  if (load && changed().length && !confirm('重新读取磁盘文件将丢弃全部未保存的更改，继续吗？')) return;
  if (save && (risky() || changed().some(k=>patch[k]===null))) {
    const notes=[];
    if (risky()) notes.push('请核对连接目标、权限、会话和数据范围。重启后可能向新目标传递已有凭据、正文、附件或归档，或执行投递与视频加载。');
    if (changed().some(k=>patch[k]===null)) notes.push('将清除选中的凭据，相关服务可能无法启动。');
    if (!confirm(notes.join('\n')+'\n确认保存全部更改吗？')) return;
  }
  busy=true;
  status();
  message(save?'正在保存…':'正在读取并校验…');
  try {
    const body=load?{}:{revision:data.revision,patch,confirm:save && risky()};
    const response=await fetch('/api/'+op,{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify(body),credentials:'omit',redirect:'error',signal:AbortSignal.timeout(15000),
    });
    const json=await response.json();
    if (!response.ok && !json.rejected) {
      message(json.message || '请求失败，请重新读取。','bad');
      if (!data) $('#subtitle').textContent='未读取配置。';
      return;
    }
    const problems=Object.keys(json.errors).length;
    if (json.rejected || op==='check') {
      issues=json.errors;
      render();
      const kind=problems?'bad':json.warnings.length?'warn':'good';
      message(problems?(save?'未保存，请检查以下设置':'请检查以下设置'):'本机字段校验通过，未检测服务连接。',kind,issues,json.warnings);
      return;
    }
    data=json;
    patch={}; issues={};
    $('#file').textContent=data.exists?'项目根目录 / .env':'.env 未创建';
    navigation();
    render();
    const notes=[...data.warnings];
    if (problems && save) notes.push('部分必填项为空，重启前请补齐。');
    if (save) message('已保存到 .env'+(data.backedUp?'，已备份原文件':'')+'。请重启相关服务。',problems?'warn':'good',data.errors,notes);
    else if (!data.exists) message('当前显示默认值。填写共享令牌并保存后，将在项目根目录创建 .env。');
    else if (notes.length || problems) message('请核对磁盘配置','warn',data.errors,notes);
    else message();
  } catch {
    message('无法确认操作结果。请检查本机设置服务，重新读取后再操作。','bad');
  } finally {
    busy=false;
    status();
    window.scrollTo(0,0);
  }
}
$('#check').onclick=()=>request('check');
$('#save').onclick=()=>request('save');
$('#reload').onclick=()=>request('load');
$('#reset').onclick=()=>{
  if (!confirm('撤销所有分区的未保存更改，恢复到上次读取或保存时的设置？')) return;
  patch={}; issues={};
  render();
  message('未保存的更改已撤销。','good');
  window.scrollTo(0,0);
};
window.addEventListener('beforeunload',event=>{
  if (changed().length) { event.preventDefault(); event.returnValue=true; }
});
window.addEventListener('keydown',event=>{
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='s') {
    event.preventDefault();
    if (!$('#save').disabled) request('save');
  }
});
if (/^[a-f0-9]{64}$/.test(token)) request('load');
else {
  token='';
  $('#subtitle').textContent='尚未授权访问配置。';
  message('请从设置服务终端重新打开包含完整凭据的本机链接。','bad');
}
