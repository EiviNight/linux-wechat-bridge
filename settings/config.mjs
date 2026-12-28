import { isIP } from 'node:net';
import { join } from 'node:path';
import { fields, pages, sections, backends } from './schema.mjs';

export class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const own = (obj,key) => Object.hasOwn(obj,key);
// Read only for validation. Never add these keys to the public schema or patch.
const guards = new Set(['AGY_TIMEOUT_MS','APPROVED_MAX_FILE_MB','WECHAT_ENABLE_TRANSFER','WECHAT_ENABLE_TOOLS','AGY_ADMIN_OPS','SILICONFLOW_API_KEY']);
const malformed = () => { throw new Problem(422,'配置文件格式异常或存在重复设置。请在本机检查引号、换行和重复键。'); };
const assignment = /^(\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*)(.*?)\s*$/u;
const escapes = {n:'\n',r:'\r',t:'\t','"':'"','\\':'\\'};

// Mirror bridge/src/config.mjs. Keep exact offsets so unrelated bytes never get reformatted.
export function parse(source) {
  if (/\0|\r(?!\n)|[\u2028\u2029]/u.test(source)) malformed();
  const entries = Object.create(null), protectedValues = new Set();
  const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = source.slice(bom.length).split(/(?<=\n)/);
  lines.forEach((original,index) => {
    const line = original.replace(/\r?\n$/,'');
    const match = assignment.exec(line);
    if (!match) return;
    const [,prefix,key,raw] = match;
    let value, literal;
    if (raw.startsWith('"') || raw.startsWith("'")) {
      const quoted = raw.startsWith('"')
        ? /^("((?:\\.|[^"\\])*)")\s*(?:#.*)?$/u.exec(raw)
        : /^('([^']*)')\s*(?:#.*)?$/u.exec(raw);
      if (!quoted) malformed();
      literal = quoted[1];
      value = raw[0] === '"' ? quoted[2].replace(/\\([nrt"\\])/gu, (_,c)=>escapes[c]) : quoted[2];
    } else {
      value = literal = raw.replace(/\s+#.*$/u,'').trim();
    }
    if (fields[key]?.type==='secret' || /(?:^|_)(?:KEY|TOKEN|PASSWORD|SECRET|PRIVATE_KEY|APIKEY)$/i.test(key)) {
      if (value.trim().length>=6) protectedValues.add(value.trim());
    }
    if (!own(fields,key) && !guards.has(key)) return;
    if (own(entries,key)) malformed();
    entries[key] = {value:value.trim(),index,prefix,suffix:original.slice(prefix.length + literal.length)};
  });
  return {entries, protectedValues, render(changes) {
    const copy = [...lines], add = [], eol = source.match(/\r?\n/)?.[0] ?? '\n';
    for (const [key,value] of Object.entries(changes)) {
      const encoded = typeof value === 'boolean' ? (key === 'WECHAT_DRY_RUN' ? String(value) : value ? '1' : '0')
        : /^[\w./:@,+~-]*$/u.test(value) ? String(value) : JSON.stringify(value);
      const entry = entries[key];
      if (entry) {
        // Always delimit a replacement before a comment, including an empty value.
        const suffix = entry.suffix.startsWith('#') ? ' '+entry.suffix : entry.suffix;
        copy[entry.index] = entry.prefix + (!encoded && suffix.includes('#') ? '""' : encoded) + suffix;
      } else add.push(key+'='+encoded);
    }
    const body = copy.join('');
    return bom + body + (add.length ? (body && !body.endsWith('\n') ? eol : '') + add.join(eol) + eol : '');
  }};
}

function normalize(field,raw) {
  if (field.type === 'bool') {
    if (field.binary && !['0','1'].includes(raw)) return raw;
    if (field === fields.WECHAT_DRY_RUN && !['0','1','true','false'].includes(raw.toLowerCase())) return raw;
    if (['1','yes','true','on'].includes(raw.toLowerCase())) return true;
    if (['0','no','false','off'].includes(raw.toLowerCase())) return false;
    return raw;
  }
  if (field.type === 'int' && /^\d+$/.test(raw)) return Number(raw);
  if (field.type === 'backend') return raw.toLowerCase();
  if (field.type === 'select' && raw === '[::1]') return '::1';
  if (['list','models'].includes(field.type)) return raw.split(/[,，\n]/u).map(v=>v.trim()).filter(Boolean).join(',');
  return raw;
}

const modelName = /^[\p{L}\p{N}_][\p{L}\p{N}_.:/@+-]*$/u;
const suspicious = /-----BEGIN [^-]*PRIVATE KEY-----|Bearer\s+\S+|sk-[A-Za-z0-9_-]{12,}|(?:api[_-]?key|token|password|secret)\s*[:=]\s*\S+|https?:\/\/[^\s/]*@/i;
const pathOK = v => /^\/[\p{L}\p{N}_./ -]+$/u.test(v) && !v.split('/').includes('..');
function hostname(v) {
  return !!isIP(v) || (v.length<=253 && !/^[\d.]+$/.test(v) &&
    v.split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)));
}
function endpoint(v) {
  const match = /^https?:\/\/(\[[\da-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?:\/|$)/i.exec(v);
  if (!match || /[\s\\?#@]/.test(v) || !hostname(match[1].replace(/^\[|\]$/g,''))) return false;
  try {
    const u = new URL(v);
    return !u.username && !u.password && u.port !== '0' && !!u.hostname &&
      (u.protocol === 'https:' || ['127.0.0.1','[::1]','localhost'].includes(u.hostname));
  } catch { return false; }
}
function invalid(f,v,python,changing) {
  if (f.type === 'bool') return typeof v !== 'boolean' && '请选择开启或关闭';
  if (f.type === 'int') return (!Number.isSafeInteger(v) || v<f.min || v>(f.max ?? Number.MAX_SAFE_INTEGER)) &&
    (f.max ? '请输入 '+f.min+' – '+f.max+' 之间的整数' : '请输入不小于 '+f.min+' 的安全整数');
  if (typeof v !== 'string' || v.length>f.maxLength || !v.isWellFormed() ||
      /[\x00-\x09\x0b-\x1f\x7f\u2028\u2029]/u.test(v) || (f.type !== 'prompt' && v.includes('\n'))) return '格式、长度或换行不符合要求';
  if (f.choices) return !f.choices.includes(v) && '请从可用选项中选择';
  if (!v) return false;
  if (f.type !== 'secret' && suspicious.test(v)) return '请移除可能包含的凭据';
  switch (f.type) {
    case 'socket': return !/^[\w.-]{1,80}$/.test(v) && '请输入 1 到 80 位字母、数字、下划线、点或连字符';
    case 'secret':
      if (v.length < (f.minLength || 0)) return '认证值长度不足';
      if (f.pathOnly) return (!/^\/(?:[\w.-]+\/)+\.ssh\/[\w.-]+$/u.test(v) || v.split('/').some(s=>s==='..'||s==='.')) && '只接受 .ssh 目录下的绝对文件路径';
      return (!/^[\x21-\x7e]+$/u.test(v) || /PRIVATE KEY-----/.test(v)) && '请使用无空格的可打印 ASCII 字符';
    case 'url': return !endpoint(v) && '请使用 HTTPS 或回环 HTTP，移除凭据、查询和片段';
    case 'host': return (!hostname(v) || v.startsWith(':')) && '请检查 SSH 主机名或 IP';
    case 'user': return !/^[\w][\w.-]*$/.test(v) && '请输入有效的 SSH 用户名';
    case 'id': return !/^[\w@.:-]+$/.test(v) && '请输入精确 ID';
    case 'path': return !pathOK(v) && '请使用不含上级跳转和特殊符号的 Linux 绝对路径';
    case 'python': return !(changing ? python.includes(v) : pathOK(v)) && '请选择可信 Python 解释器';
    case 'model': return !modelName.test(v) && '请检查模型标识';
    case 'models': return v.split(',').some(m=>!modelName.test(m)) && '请用逗号分隔有效模型标识';
    case 'list': {
      const ids=v.split(',');
      if (changing && ids.includes('*')) return '请逐项指定，不能在此授权全部会话';
      if (f===fields.WECHAT_SELF_NAMES) return false;
      if (ids.some(id=>/[\s*]/u.test(id) && id!=='*')) return '请填写精确会话 ID';
      if (f===fields.WECHAT_ALLOWED_GROUPS && ids.some(id=>id!=='*' && !/^.+@chatroom$/u.test(id))) return '群 ID 需要 @chatroom 后缀';
      if (f===fields.WECHAT_ALLOWED_PRIVATE && ids.some(id=>id.endsWith('@chatroom'))) return '群 ID 请填入群聊名单';
      return false;
    }
  }
}

export function configure(doc, root, patch = {}, confirm = false) {
  const python = ['/usr/bin/python3','/usr/local/bin/python3',
    ...['','dsh'].flatMap(dir=>['python3','python'].map(name=>join(root,'.venv',dir,'bin',name))).filter(pathOK)];
  const values = {}, secrets = {}, errors = {}, changes = {}, warnings = [], hidden = [];
  const {entries} = doc;
  for (const [key,raw] of Object.entries(patch)) {
    if (!own(fields,key)) throw new Problem(400,'包含不支持的设置。');
    const f = fields[key];
    if (f.type === 'secret' && raw === '') continue;
    if (f.type === 'secret' && raw === null) { changes[key]=''; continue; }
    if (typeof raw === 'boolean' && f.type === 'bool' || typeof raw === 'number' && f.type === 'int') {
      changes[key]=raw;
    } else if (typeof raw === 'string' && f.type !== 'bool' && raw.length<=f.maxLength &&
       !/[\x00-\x09\x0b-\x1f\x7f\u2028\u2029]/.test(raw) && (f.type==='prompt' || !raw.includes('\n')) &&
       (f.type !== 'secret' || raw.trim()===raw)) {
      changes[key]=normalize(f,raw.trim());
    } else errors[key]='请检查类型、长度、空格或换行';
  }
  const backend = changes.BACKEND ?? entries.BACKEND?.value.toLowerCase() ?? 'mock';
  const protectedValues = [...doc.protectedValues];
  for (const [key,v] of Object.entries(changes)) {
    if (fields[key].type==='secret' && v.length>=6) protectedValues.push(v);
  }
  for (const [key,f] of Object.entries(fields)) {
    const active = !f.backend || f.backend===backend;
    const changed = own(changes,key);
    const entry = entries[key] ?? (key==='MODEL_TIMEOUT_MS' && backend==='agy' ? entries.AGY_TIMEOUT_MS : undefined);
    const v = changed ? changes[key] : entry ? normalize(f,entry.value) : f.initial;
    const repeated = f.type!=='secret' && typeof v==='string' &&
      protectedValues.some(secret=>v.includes(secret));
    const problem = repeated ? '请移除可能包含的凭据' : invalid(f,v,python,changed);
    if (problem && (active || changed)) errors[key]=problem;
    if (active && f.required && (v==='' || v===false)) {
      if (f.type==='secret' && changed && v==='') warnings.push(f.label+'已指定清除，当前配置将无法启动。');
      else errors[key]='当前配置需要填写或确认此项';
    }
    if (f.type==='secret') secrets[key]=!!v;
    else if (problem) { hidden.push(key); values[key]=''; }
    else values[key]=v;
    if (f.type==='list' && typeof v==='string' && v.split(',').includes('*')) warnings.push(f.label+'含通配符，请检查授权范围。');
  }
  if (values.WECHAT_ENABLE_SEND && !secrets.WECHAT_BRIDGE_TOKEN) errors.WECHAT_BRIDGE_TOKEN='允许发送时不能清除共享令牌';
  const approved=Number(entries.APPROVED_MAX_FILE_MB?.value ?? 200);
  if (!Number.isSafeInteger(approved) || values.GROUP_MAX_FILE_MB>approved)
    errors.GROUP_MAX_FILE_MB='请检查本机批准的文件上限，群文件上限不能超过该值';
  const enabled = key=>entries[key] && ['1','yes','true','on'].includes(entries[key].value.toLowerCase());
  if (changes.WECHAT_ENABLE_SEND===true || changes.WECHAT_DRY_RUN===false) {
    if (!confirm) errors[changes.WECHAT_ENABLE_SEND ? 'WECHAT_ENABLE_SEND':'WECHAT_DRY_RUN']='请明确确认发送风险';
    if (enabled('WECHAT_ENABLE_TRANSFER'))
      errors.WECHAT_ENABLE_SEND='存在需人工审查的高权限设置，请先在本机核对并关闭';
  }
  if (enabled('WECHAT_ENABLE_TOOLS') && (changes.BACKEND==='agy' || Object.keys(changes).some(k=>k.startsWith('AGY_') && !(k==='AGY_ENABLE_MEDIA' && changes[k]===false))))
    errors.BACKEND='现有高权限配置可能随切换一起生效，请先在本机核对并关闭';
  const routes=['WECHAT_ALLOWED_PRIVATE','WECHAT_ALLOWED_GROUPS','WECHAT_DRIVER_ALLOWED_CHATS',
    'WECHAT_DRIVER_URL','WECHAT_SELF_WXID','WECHAT_DB_DIR','WECHAT_BRIDGE_TOKEN'];
  for (const key of routes) {
    if (!changes[key]) continue;
    if (enabled('WECHAT_ENABLE_TRANSFER') || enabled('WECHAT_ENABLE_TOOLS'))
      errors[key]='已配置转账或工具权限，请先在本机审查并关闭，再更改路由或授权范围';
    else if (values.WECHAT_ENABLE_SEND && !confirm) errors[key]='发送已开启，请确认目标与权限变化';
  }
  if (Object.keys(changes).some(k=>['url','socket','host','python','backend'].includes(fields[k].type)))
    warnings.push('重启后新目标可能接收聊天内容和已有凭据，请先核实目标。');
  for (const [key,value] of Object.entries(changes)) {
    if (value===true && (fields[key].page==='video' || key==='PLATFORM_INCLUDE_SUMMARY' || key==='AGY_ENABLE_MEDIA') && !confirm)
      errors[key]='请确认新增权限和数据范围';
  }
  const credential = key=>changes[key] ?? entries[key]?.value;
  if (credential('WECHAT_BRIDGE_TOKEN') && credential('WECHAT_BRIDGE_TOKEN')===credential('SILICONFLOW_API_KEY'))
    errors.WECHAT_BRIDGE_TOKEN='请使用独立的桥接令牌，不要复用上游凭据';
  for (const key of ['MAIBOT_SECRET','ASTRBOT_API_KEY','DSH_API_KEY','OPENAI_API_KEY']) {
    if (credential(key) && credential(key)===credential('WECHAT_BRIDGE_TOKEN') &&
        (fields[key].backend===backend || own(changes,key))) errors[key]='请勿复用桥接令牌';
  }
  if (values.WECHAT_AUTO_LOAD_VIDEO) warnings.push('视频加载仅在驱动允许真实操作且目标在名单内时生效。');
  if (!values.WECHAT_DB_DIR || !values.WECHAT_SELF_WXID) warnings.push('自带驱动需要授权导出目录和自身微信 ID。使用独立驱动可留空。');
  if (values.WECHAT_BRIDGE_HOST!=='127.0.0.1') warnings.push('自带驱动固定向 127.0.0.1 上报，请确认桥接监听该地址。');
  if (values.PLATFORM_INCLUDE_SUMMARY) warnings.push('麦麦和 AstrBot 总结请求可包含归档原文与昵称。');
  if (values.WECHAT_ENABLE_SEND && values.WECHAT_DRY_RUN===false) warnings.push('两端设置可能允许真实投递。');
  if (values.WECHAT_DRIVER_URL) {
    const u = new URL(values.WECHAT_DRIVER_URL);
    if (['127.0.0.1','[::1]','localhost'].includes(u.hostname) && Number(u.port || (u.protocol==='http:'?80:443))!==values.WECHAT_DRIVER_PORT)
      warnings.push('本机驱动地址与驱动端口不同，请确认是否使用独立驱动。');
  }
  const timeouts={};
  if (!entries.MODEL_TIMEOUT_MS && entries.AGY_TIMEOUT_MS) {
    const f=fields.MODEL_TIMEOUT_MS;
    const value=normalize(f,entries.AGY_TIMEOUT_MS.value);
    timeouts.agy=invalid(f,value) ? '' : value;
    timeouts.default=f.initial;
  }
  return {state:{values,secrets,errors,warnings,hidden,python,pages,fields,sections,backends,timeouts},changes};
}
