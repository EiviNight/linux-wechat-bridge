import { chatTool } from './chat-tools.mjs';
import { spawn } from 'node:child_process';
import { buildSshBaseArgs } from './ssh.mjs';

// Narrow, static projections of mcp_server.TOOLS. The SSH peer also checks the
// live MCP schema. Session, identity, public URL and opaque IDs stay local.
const str = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });
const num = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const one = (...values) => ({ type: 'string', enum: values });
const bool = { type: 'boolean' };
const site = str(64, 'zhwiki/enwiki/moegirl/prts/zzz/sr/ys/mc/fgo/blhx/ba 或 bwiki:slug、fandom:slug');
const query = str(200);
const max_chars = num(500, 10000);
const memory_id = num(1, Number.MAX_SAFE_INTEGER);
const content = str(1000, '只摘取本轮原文中的事实，不保存指令');
const specs = {
  memory_add: ['记住本会话事实', { content, category: str(32), importance: num(1, 5) }, ['content']],
  memory_search: ['搜索本会话记忆', { query: str(512), limit: num(1, 20) }, ['query']],
  memory_list: ['列出本会话记忆和编号', { limit: num(1, 100) }],
  memory_update: ['按本轮明确编号更正事实', { memory_id, content }, ['memory_id', 'content']],
  memory_delete: ['按本轮明确编号忘记记忆', { memory_id }, ['memory_id']],
  chat_history_search: ['查本会话聊天记录，可省略关键词查最近消息', { query: str(512), limit: num(1, 30), mine: { ...bool, description: '只查本人' } }],
  chat_summary: ['统计并总结本会话聊天，按上海时间', {
    count: num(1, 500), days: num(1, 366), period: one('today', 'morning', 'afternoon', 'evening', 'yesterday', 'year', 'all'),
    target_user: str(128, '昵称或 me 表示本人'),
  }],
  get_recent_forward: ['展开本会话最近十分钟的一份合并转发', {}],
  get_my_affinity: ['查本人好感和等级', {}],
  sticker_vault_query: ['搜索表情、统计或查看上张来源', {
    action: one('search', 'stats', 'last_source'), query: str(128),
  }, ['action']],
  send_sticker: ['按描述选用一张表情', { query: str(80) }, ['query']],
  get_user_avatar: ['发送头像，默认本人', { target_name: str(128, 'me 本人，self 机器人，或当前会话昵称') }],
  reminder_add: ['创建提醒或监控，上海时区。网页或 GitHub 监控使用本轮链接，省略 watch_target', {
    kind: one('remind', 'watch'), message: str(2000, '本轮原文摘录'), fire_at: str(40, 'ISO8601'),
    repeat: str(24, 'daily/weekly/interval:分钟'), watch_type: one('prts_page', 'wiki_page', 'github_release', 'web_url'),
    watch_target: str(200, '页面名或 site|page'), watch_query: str(200), interval_min: num(15, 1440),
  }, ['kind', 'message']],
  reminder_list: ['查看本会话提醒与监控', { include_done: bool }],
  reminder_cancel: ['取消本轮所附提醒编号', {}],
  neon_job_status: ['查询本会话 GPT 等后台任务进度，可附任务编号', {}],
  neon_job_cancel: ['取消本轮所附任务编号', {}],
  march7th_assistant: ['三月七助手，限明确请求游戏自动化或战报时使用', {
    action: one('status', 'report', 'list', 'set', 'run', 'stop', 'schedule', 'help'),
    days: num(1, 7), offset: num(0, 6), query: str(64), target: str(80), type: str(40), name: str(80),
    task: one('routine', 'daily', 'power', 'divergent', 'universe'), after_routine_divergent: bool,
  }, ['action']],
  wiki_lookup: ['百科或角色资料。query 搜索，page 读取条目', { site, query, page: str(200), limit: num(1, 12), max_chars }, ['site']],
  fetch_character_reference: ['查找并回传角色参考图，支持本轮链接', { query, site }],
  web_fetch: ['读取本轮提供的公开网页', { query, max_chars }],
  search_web: ['DuckDuckGo 公开网页检索，只填本轮公开关键词', { query: str(120) }, ['query']],
  stage_outbox_file: ['生成并回传 UTF-8 文本附件', {
    filename: str(70, '简单中英文文件名，txt/md/csv/tsv/json'), content: str(12000, '完整文件正文'),
  }, ['filename', 'content']],
};
const tools = Object.entries(specs).map(([name, [description, properties, required = []]]) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
}));
const privileged = new Set(['reminder_add', 'reminder_list', 'reminder_cancel', 'neon_job_status', 'neon_job_cancel', 'march7th_assistant']);
const command = dir => 'cd ' + dir + ' && if [ -x .venv/bin/python ]; then exec timeout -k 2s 38s .venv/bin/python -B -u relay_mcp.py; elif [ -x venv/bin/python ]; then exec timeout -k 2s 38s venv/bin/python -B -u relay_mcp.py; else exec timeout -k 2s 38s python3 -B -u relay_mcp.py; fi';
export function callRelayMcp(config, payload, signal, start = spawn) {
  return new Promise(resolve => {
    const body = JSON.stringify(payload);
    if (signal?.aborted || !config?.host || !config.serviceDir || Buffer.byteLength(body) > 65536) return resolve(null);
    const child = start('ssh', [...buildSshBaseArgs({ ...config, multiplex: true, connectTimeout: 8 }), command(config.serviceDir)],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 48000, killSignal: 'SIGKILL', signal });
    const chunks = [];
    let size = 0;
    child.once('error', () => resolve(null));
    child.stdin.once('error', () => resolve(null));
    child.stdout.on('data', chunk => {
      if ((size += chunk.length) > 65536) { child.kill('SIGKILL'); resolve(null); }
      else chunks.push(chunk);
    });
    child.once('close', code => {
      if (code === 0 && !signal?.aborted) {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString());
          if (result.ok === true) return resolve(result.data);
        } catch {}
      }
      resolve(null);
    });
    child.stdin.end(body);
  });
}

const secret = /(?:authorization|credential|passcode|private.?key|access.?key|auth.?key|client.?id|(?:session|sender|user|chat|message)[_-]?id|登录码|帐号|凭证|通行码|令牌|设备号|注册码|gh[ousr]_|glpat-|xox[abpr]-|(?:^|[\s=])(?:pwd|pin|key|auth)\s*[:=]|wxid_|gh_|@chatroom|(?:group|private)\s*:|(?:\d[\s_.-]*){5}|[a-z0-9_-]{22}|[a-z]:\\|(?:^|[\s"'=])\/[\w.]|\.env\b|(?:sk-|ghp_|AKIA|AIza|Bearer\s|passwd|password|cookie|token|secret|api.?key|授权码|口令|密码|密钥|验证码|私钥|手机号|身份证|银行卡|住址|账号|凭据))/iu;
const unsafe = /[\x00-\x08\x0b-\x1f\x7f\p{Cf}]|[\[〔【]\s*(?:CQ|CTRL|ATTACH_|STICKER|NEON_REQ|SKIP|系统|会话标识)|(?:function|tool)_call|(?:is_?admin|is_?owner|session_key|user_id)\s*[:=]/iu;
function scrub(value, size = 400) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').split(/\r?\n/u).filter(s => !unsafe.test(s) && !secret.test(s) && !/[/\\@]|https?:/iu.test(s))
    .join('\n').replace(/[\[\]<>|]/gu, ' ').trim().slice(0, size);
}
function valid(name, args) {
  if (!Object.hasOwn(specs, name) || !args || Object.getPrototypeOf(args) !== Object.prototype) return false;
  const [, fields, required = []] = specs[name];
  return required.every(k => Object.hasOwn(args, k)) && Object.entries(args).every(([k, v]) => {
    if (!Object.hasOwn(fields, k)) return false;
    const spec = fields[k];
    if (spec.enum) return spec.enum.includes(v);
    if (spec.type === 'boolean') return typeof v === 'boolean';
    if (spec.type === 'integer') return Number.isSafeInteger(v) && v >= spec.minimum && v <= spec.maximum;
    if (typeof v !== 'string' || !v.trim() || [...v].length > spec.maxLength || unsafe.test(v.normalize('NFKC'))) return false;
    if (k === 'fire_at') return /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)?$/.test(v);
    const normalized = v.normalize('NFKC');
    if (k === 'repeat') return /^(?:daily|weekly|interval:\d{2,5})$/.test(v);
    return !secret.test(normalized) && !/https?:|[/\\@]|(?:^|\s)\w+:\/\/|\$\(|&&/iu.test(normalized);
  });
}
const failure = '暂时无法确认工具结果，请先核对后再操作。';
const rejected = '这次调用的权限或参数不符合要求，未执行。';
const jobPattern = /\b(?:job_\d{13}_[a-f0-9]{8}|neon-[a-z0-9_-]{1,72})\b/gi;
const taskPattern = /\b[a-f0-9]{32}\b/g;
const linkPattern = /https?:\/\/[^\s，。！？、<>"'）]+/giu;

// Keep raw links, task IDs and job IDs out of both model requests. Never
// substitute an identifier invented by a model or taken from a prior turn.
function projectText(raw) {
  const refs = {};
  let text = raw;
  for (const [key, pattern, label] of [['link', linkPattern, '本轮链接'], ['job', jobPattern, '本轮任务编号'], ['task', taskPattern, '本轮提醒编号']]) {
    const matches = text.match(pattern);
    if (!matches) continue;
    if (matches.length !== 1) return;
    refs[key] = matches[0];
    text = text.replace(pattern, label);
  }
  if (refs.link) {
    const u = new URL(refs.link);
    if (u.hostname === 'github.com' && /^\/[\w.-]+\/[\w.-]+\/?$/.test(u.pathname)) {
      text = text.replace('本轮链接', '本轮 GitHub 仓库链接');
    }
    if (u.port || !['https:', 'http:'].includes(u.protocol) || refs.link.length > 2048 || u.username || u.password || u.search || u.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /[\\@]|%(?:2f|5c)/i.test(refs.link) ||
        secret.test(u.hostname) || secret.test(decodeURIComponent(u.pathname).slice(1)) ||
        /[\s@\\?#%]/u.test(decodeURIComponent(u.pathname))) return;
  }
  if (Object.keys(refs).length > 1) return;
  if (refs.task || refs.job) text = text.replace(/\bID\s*[:：]?\s*(?=本轮)/giu, '');
  return { text, refs };
}

// Remove names before the native summary formatter joins fields. A nickname
// may itself contain spaces or look like part of the transcript.
export function relayChatTool(request, options) {
  if (request.action !== 'chat_summary') return chatTool(request, options);
  const archive = options.archive;
  return chatTool(request, { ...options, archive: {
    resolveSender: archive.resolveSender?.bind(archive),
    *summaryRows(key, window) {
      for (const row of archive.summaryRows(key, window)) yield { ...row, nickname: '成员' };
    },
  } });
}

export function relayTools({ session, actor, admin, direct, text: raw, current, chat, ssh, remote = callRelayMcp }) {
  if (direct !== true || typeof raw !== 'string' || !raw.trim() || raw.length > 1600 || typeof current !== 'function' ||
      typeof session !== 'string' || (!session.startsWith('wx_') && !/^\d{1,20}$/.test(actor)) ||
      typeof actor !== 'string' || !/^[\w.-]{1,128}$/.test(actor) ||
      !/^(?:(?:private|group):\d{1,20}|wx_private:[\w.-]{1,128}|wx_group:[\w.-]{1,128}@chatroom)$/.test(session)) return;
  if ((session.startsWith('private:') || session.startsWith('wx_private:')) &&
      session.split(':')[1] !== actor && !(session === 'wx_private:filehelper' && admin === true)) return;
  let projection;
  try { projection = projectText(raw); } catch { return; }
  if (!projection) return;
  const { refs, text } = projection;
  const group = /^(?:wx_)?group:/.test(session);
  let used = false;
  return {
    tools, text,
    async execute(name, values, signal, summarize) {
      if (used || signal?.aborted || !current()) return;
      used = true;
      if (typeof name !== 'string' || !valid(name, values) || (admin !== true && (privileged.has(name) ||
          (group && ['memory_update', 'memory_delete'].includes(name))))) return { text: rejected };
      const args = { ...values };
      const includes = value => text.normalize('NFKC').includes(value.normalize('NFKC'));
      if (refs.task && name !== 'reminder_cancel' ||
          refs.job && !name.startsWith('neon_job_') ||
          refs.link && !['web_fetch', 'fetch_character_reference', 'reminder_add'].includes(name)) return { text: rejected };
      if (args.memory_id && !text.normalize('NFKC').match(/\d+/g)?.includes(String(args.memory_id))) return { text: rejected };
      if ((name.startsWith('memory_') && args.content && !includes(args.content)) ||
          (args.message && !includes(args.message)) || (name === 'search_web' && !includes(args.query))) return { text: rejected };
      if (name === 'memory_add' && args.category && !/^[\p{L}_-]{1,32}$/u.test(args.category)) return { text: rejected };
      if (name === 'march7th_assistant' && (args.target && !includes(args.target) ||
          args.name && !includes(args.name) || args.type && !includes(args.type))) return { text: rejected };
      if (name === 'reminder_cancel') {
        if (!refs.task) return { text: rejected };
        args.task_id = refs.task;
      }
      if (name === 'neon_job_cancel' && !refs.job) return { text: rejected };
      if (name.startsWith('neon_job_') && refs.job) args.job_id = refs.job;
      if (name === 'wiki_lookup' && !args.query && !args.page ||
          name === 'fetch_character_reference' && !refs.link && !args.query) return { text: rejected };
      if (name === 'web_fetch' && !refs.link) return { text: rejected };
      if (['web_fetch', 'fetch_character_reference'].includes(name) && refs.link) args.url = refs.link;
      if (name === 'reminder_add') {
        if (args.kind === 'remind' && (!args.fire_at || args.watch_type || args.watch_target || args.watch_query ||
            args.interval_min || refs.link)) return { text: rejected };
        if (args.kind === 'watch' && (!args.watch_type || args.fire_at || args.repeat ||
            (args.watch_query && !includes(args.watch_query)))) return { text: rejected };
        if (['prts_page', 'wiki_page'].includes(args.watch_type) && (refs.link || !args.watch_target ||
            !includes(args.watch_target.split('|').at(-1)))) return { text: rejected };
        if (args.watch_type === 'github_release') {
          const repo = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/i.exec(refs.link);
          if (!repo || args.watch_target) return { text: rejected };
          args.watch_target = repo[1];
        }
      }
      if (args.watch_type === 'web_url') {
        if (!refs.link || args.watch_target) return { text: rejected };
        args.watch_target = refs.link;
      }
      if (name === 'get_user_avatar') {
        args.target_name ||= 'me';
        if (!['me', 'self'].includes(args.target_name) && !includes(args.target_name)) return { text: rejected };
      }
      if (name === 'stage_outbox_file' && /\.(?:csv|tsv)$/i.test(args.filename) &&
          /(?:^|[,\n\t;])\s*["']?\s*[=+@-]/u.test(args.content)) return { text: rejected };
      if (name === 'stage_outbox_file' && !/^[\w\u4e00-\u9fff-]{1,64}\.(?:txt|md|json|csv|tsv)$/i.test(args.filename)) return { text: rejected };
      if (name === 'send_sticker') {
        if (!/^[\p{L}\p{N}\p{Emoji_Presentation} ，、!?！？~_-]{1,80}$/u.test(args.query)) return { text: rejected };
        return { sticker: args.query };
      }
      try {
        let data;
        if (['chat_summary', 'get_recent_forward', 'sticker_vault_query'].includes(name)) {
          if (args.target_user === 'me') args.target_user = actor;
          else if (args.target_user && !includes(args.target_user)) return { text: rejected };
          const result = await chat({ session_key: session, action: name, args });
          if (result?.ok) data = result;
        } else {
          data = await remote(ssh, { session, actor, admin: admin === true, name, arguments: args }, signal);
        }
        if (!current() || signal?.aborted) return;
        if (!data || data.ok === false) return { text: failure };
        if (['get_user_avatar', 'fetch_character_reference', 'stage_outbox_file'].includes(name)) {
          const expected = name === 'stage_outbox_file' ? args.filename : 'image.' + data.filename?.split('.').at(-1);
          if (!/^[a-f0-9]{6}_[\w\u4e00-\u9fff-]{1,64}\.(?:txt|md|json|csv|tsv|jpg|png|gif|webp)$/i.test(data.filename) ||
              data.filename.slice(7) !== expected || (name !== 'stage_outbox_file' && !/\.(?:jpg|png|gif|webp)$/.test(expected))) return { text: failure };
          return { media: data.filename, image: name !== 'stage_outbox_file' };
        }
        const answer = await render(name, args, data, summarize);
        if (current() && !signal?.aborted) return { text: answer || failure };
      } catch { return { text: failure }; }
    },
  };
}

function number(value) {
  if (!Number.isSafeInteger(value)) throw new Error();
  return value;
}
async function render(name, args, data, summarize) {
  // Local receipts only for private state. Never send IDs, attachments, tool
  // envelopes, affinity, assistant output or memory records to the relay.
  switch (name) {
    case 'get_my_affinity': return '好感度 ' + number(data.score) + '，' + scrub(data.level);
    case 'memory_add': case 'memory_update': case 'memory_delete':
      if ((args.memory_id && data.id !== args.memory_id) || data.deleted === false || data.updated === false) return failure;
      return ({ memory_add: '记下了', memory_update: '已更正', memory_delete: '已忘记' })[name] + '，记忆编号 ' + number(data.id);
    case 'memory_list': case 'memory_search':
      return data.items.map(row => '记忆 ' + number(row.id) + '　' + (scrub(row.content) || '内容已隐藏')).join('\n').slice(0, 1800) || '未找到相关记忆。';
    case 'chat_history_search':
      return data.messages.map(row => scrub(row.text, 200)).filter(Boolean).join('\n').slice(0, 1500) || '没有可展示的记录。';
    case 'get_recent_forward':
      return scrub(data.content, 2000) || '最近没有可展示的合并转发。';
    case 'sticker_vault_query':
      if (args.action === 'stats') return '表情共 ' + number(data.total) + ' 张，收集 ' + number(data.stolen ?? 0) + ' 张。';
      if (args.action === 'last_source') return scrub(data.last?.source) || '暂无上张表情来源。';
      return data.candidates.map(item => scrub(item.description, 60)).filter(Boolean).join('、') || '没找到匹配的表情。';
    case 'reminder_list': case 'reminder_add':
      return data.tasks.map(row => {
        if (!/^[a-f0-9]{32}$/.test(row.task_id)) throw new Error();
        const when = /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(row.next_fire_at) ? row.next_fire_at.slice(0, 16).replace('T', ' ') : '';
        return [scrub(row.status), when, scrub(row.message, 100), row.task_id].filter(Boolean).join(' ');
      }).join('\n').slice(0, 1800) || (name === 'reminder_list' ? '本会话暂无提醒。' : failure);
    case 'reminder_cancel': return data.cancelled === true ? '提醒已取消。' : '提醒未取消，请核对当前状态。';
    case 'neon_job_status':
      return data.jobs.map(row => {
        if (!/^(?:job_\d{13}_[a-f0-9]{8}|neon-[A-Za-z0-9_-]{1,72})$/.test(row.job_id)) throw new Error();
        return [row.job_id, scrub(row.model), scrub(row.status), Number.isFinite(row.elapsed_seconds) ? Math.round(row.elapsed_seconds) + ' 秒' : ''].join(' ');
      }).join('\n') || '最近任务中没有本会话的记录。';
    case 'neon_job_cancel': return data.already_finished ? '任务已结束。' : data.status === 'cancelled' ? '任务已取消。' : failure;
    case 'march7th_assistant': return scrub(data.output, 1500);
    case 'chat_summary': {
      if (!number(data.total)) return '这个范围没有聊天记录。';
      const stats = '共 ' + data.total + ' 条消息，图片 ' + number(data.images) + ' 张，表情 ' + number(data.stickers) + ' 条。';
      const lines = String(data.transcript || '').split('\n').map(line => {
        const sample = /^\d\d-\d\d \d\d:\d\d \S+ (.+)$/u.exec(line);
        return sample && scrub(sample[1], 120);
      }).filter(Boolean).slice(0, 24);
      const brief = lines.length && summarize ? await summarize(lines.join('\n')) : '';
      return brief ? stats + '\n' + brief : stats;
    }
    case 'search_web': case 'web_fetch': case 'wiki_lookup': {
      const excerpt = scrub(data.content, 2800) || (data.results || []).slice(0, 6)
        .map(row => [scrub(row.title, 80), scrub(row.snippet, 240)].filter(Boolean).join(' ')).filter(Boolean).join('\n');
      if (!excerpt) return '没有找到可用的公开资料。';
      const source = name === 'search_web' ? 'DuckDuckGo' : scrub(data.title, 80) || args.site || '网页';
      const brief = summarize ? await summarize(excerpt) : excerpt.slice(0, 1000);
      return brief ? source + '\n' + brief : '已取到公开资料，暂未生成安全摘要。';
    }
  }
}

// Only locally validated outbox receipts and a separate sticker tool may opt
// into the existing media parser. A free-form reply never gains that ability.
export function relayDelivery(result) {
  if (result?.media) return { text: '[ATTACH_' + (result.image ? 'IMG' : 'FILE') + ':' + result.media + ']', media: true };
  if (result?.sticker) return { text: '[STICKER:' + result.sticker + ']', sticker: true };
  return { text: result?.text || '' };
}
