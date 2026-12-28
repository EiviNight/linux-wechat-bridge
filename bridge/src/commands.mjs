import { recommendSticker } from './chat-features.mjs';
import { localHelp } from './local-insights.mjs';
import { isChatControl } from './splitter.mjs';
import { marchShortcut, runMarchShortcut } from './march-shortcuts.mjs';
import { blacklistCommands, normalizeBlacklistCommand, runBlacklistCommand } from './group-blacklist.mjs';
import { mixedStickerScope, stickerCommand, stickerTarget } from './sticker-controls.mjs';
import { queryQuota } from './quota.mjs';
import { affinityReply, selfAffinity } from './affinity-command.mjs';
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_MODEL, isAdminWx } from './config.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildSshBaseArgs as buildSharedSshBaseArgs } from './ssh.mjs';

const execFileAsync = promisify(execFile);
export const MODEL_ALIASES = Object.freeze({
  '氢': 'gemini-4-hydrogen-medium',
  '氢基米': 'gemini-4-hydrogen-medium',
  'hydrogen': 'gemini-4-hydrogen-medium',
  '氦': 'gemini-helium-medium',
  '氦基米': 'gemini-helium-medium',
  'helium': 'gemini-helium-medium',
  'helium-low': 'gemini-helium-low',
  'helium低': 'gemini-helium-low',
  '氦低': 'gemini-helium-low',
  '氦基米低': 'gemini-helium-low',
  'helium-medium': 'gemini-helium-medium',
  'helium中': 'gemini-helium-medium',
  '氦中': 'gemini-helium-medium',
  '氦基米中': 'gemini-helium-medium',
  'helium-high': 'gemini-helium-high',
  'helium高': 'gemini-helium-high',
  '氦高': 'gemini-helium-high',
  '氦基米高': 'gemini-helium-high',
  'helium-xhigh': 'gemini-helium-xhigh',
  'helium超高': 'gemini-helium-xhigh',
  '氦超高': 'gemini-helium-xhigh',
  '氦基米超高': 'gemini-helium-xhigh',
  'neon-low': 'gemini-4-neon-low',
  'neon低': 'gemini-4-neon-low',
  'neon-medium': 'gemini-4-neon-medium',
  'neon中': 'gemini-4-neon-medium',
  'neon高': 'gemini-4-neon-high',
  'neon': 'gemini-4-neon-high',
  'neon-high': 'gemini-4-neon-high',
  'neon-xhigh': 'gemini-4-neon-xhigh',
  'neon超高': 'gemini-4-neon-xhigh',
  'claude': 'claude-opus-5-5-medium',
  'opus': 'claude-opus-5-5-medium',
  'claude-opus': 'claude-opus-5-5-medium',
  'opus-low': 'claude-opus-5-5-low',
  'opus-medium': 'claude-opus-5-5-medium',
  'opus-high': 'claude-opus-5-5-high',
  'opus低': 'claude-opus-5-5-low',
  'opus中': 'claude-opus-5-5-medium',
  'opus高': 'claude-opus-5-5-high',
  'sonnet': 'claude-sonnet-5-5-medium',
  'claude-sonnet': 'claude-sonnet-5-5-medium',
  'sonnet-low': 'claude-sonnet-5-5-low',
  'sonnet-medium': 'claude-sonnet-5-5-medium',
  'sonnet-high': 'claude-sonnet-5-5-high',
  'sonnet低': 'claude-sonnet-5-5-low',
  'sonnet中': 'claude-sonnet-5-5-medium',
  'sonnet高': 'claude-sonnet-5-5-high',
  'carbon': 'gemini-4-carbon-medium',
  'carbon-low': 'gemini-4-carbon-low',
  'carbon-medium': 'gemini-4-carbon-medium',
  'carbon-high': 'gemini-4-carbon-high',
  'carbon低': 'gemini-4-carbon-low',
  'carbon中': 'gemini-4-carbon-medium',
  'carbon高': 'gemini-4-carbon-high',
  'hydrogen-high': 'gemini-4-hydrogen-high',
  'orchestrator': 'gemini-pro-orchestrator-neon',
  '默认': 'default',
});

function buildSshBaseArgs(sshConfig) {
  return [...buildSharedSshBaseArgs({ ...sshConfig, multiplex: true, connectTimeout: 10 })];
}

async function runRemoteArgv(config, argv, timeout = 30_000) {
  if (!config.remoteEnabled) throw new Error('Remote services disabled');
  const sshConfig = {
    host: config.agySshHost, user: config.agySshUser, port: config.agySshPort,
    identityFile: config.agySshKey, knownHostsFile: config.agySshKnownHosts,
  };
  if (!/^[A-Za-z0-9_.:\[\]-]+$/.test(String(sshConfig.host || '')) || String(sshConfig.host).startsWith('-')) throw new Error('Invalid SSH host');
  if (sshConfig.user && !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(String(sshConfig.user))) throw new Error('Invalid SSH user');
  if (sshConfig.port && (!/^\d+$/.test(String(sshConfig.port)) || Number(sshConfig.port) < 1 || Number(sshConfig.port) > 65535)) throw new Error('Invalid SSH port');
  const payload = Buffer.from(JSON.stringify(argv), 'utf8').toString('base64');
  const script = `import base64,json,subprocess,sys;sys.exit(subprocess.call(json.loads(base64.b64decode('${payload}'))))`;
  const encodedScript = Buffer.from(script, 'utf8').toString('base64');
  const remoteCommand = `python3 -c 'import base64;exec(base64.b64decode("${encodedScript}"))'`;
  const args = buildSshBaseArgs(sshConfig);
  const destination = sshConfig.user ? `${sshConfig.user}@${sshConfig.host}` : String(sshConfig.host);
  if (!args.includes(destination)) args.push(destination);
  args.push(remoteCommand);
  const { stdout } = await execFileAsync('ssh', args, {
    timeout, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  return String(stdout || '').trim();
}

async function runMemoryCommand(config, sessionKey, action, id) {
  if (typeof sessionKey !== 'string' || !sessionKey.trim() || sessionKey.includes('\0')) throw new Error('Invalid session key');
  if (action === 'add') {
    const content = typeof id === 'string' ? id.trim() : '';
    if (!content || content === '[object Object]' || content.includes('\0') || Array.from(content).length > 500) {
      return '用法：/记住 <内容>，请输入 1～500 字有效记忆。';
    }
    const base = ['python3', config.agyServiceDir + '/memory_engine.py'];
    const argv = content.startsWith('-')
      ? [...base, 'add', '--pinned', '--', sessionKey, content]
      : [...base, 'add', sessionKey, content, '--pinned'];
    try {
      const raw = await runRemoteArgv(config, argv, 60_000);
      let saved;
      try { saved = JSON.parse(raw); } catch { saved = null; }
      if (saved?.error || saved?.ok === false || saved?.success === false) return '核心长期记忆写入失败，请稍后重试。';
      const memoryId = saved?.id ?? saved?.memory_id ?? saved?.memory?.id;
      const validId = /^\d+$/.test(String(memoryId));
      if (validId && [true, 1].includes(saved?.pinned ?? saved?.memory?.pinned)) {
        return `已写入核心长期记忆 #${memoryId}（置顶，换窗不遗忘）。`;
      }
      const items = JSON.parse(await runRemoteArgv(config, [...base, 'list', sessionKey]));
      const confirmed = Array.isArray(items) && items.find(m => m && [true, 1].includes(m.pinned) && /^\d+$/.test(String(m.id)) && (validId ? String(m.id) === String(memoryId) : m.content === content));
      if (confirmed) return `已写入核心长期记忆 #${confirmed.id}（置顶，换窗不遗忘）。`;
      return '暂未确认记忆已置顶，请用 /memory 核对。';
    } catch {
      return '记忆写入或核验失败，请先用 /memory 核对，避免重复写入。';
    }
  }
  if (!['list', 'delete'].includes(action) || (action === 'delete' && !/^\d+$/.test(String(id)))) throw new Error('Invalid memory command');
  const argv = action === 'delete'
    ? ['python3', config.agyServiceDir + '/memory_engine.py', 'delete', String(id), sessionKey]
    : ['python3', config.agyServiceDir + '/memory_engine.py', 'list', sessionKey];
  const trimmed = await runRemoteArgv(config, argv);
  if (action === 'delete') {
    try {
      const parsed = JSON.parse(trimmed || '{}');
      return parsed.deleted ? `已忘掉记忆 #${id}。` : `没找到编号 #${id} 的记忆。`;
    } catch {
      return `无法确认记忆 #${id} 的删除结果，请用 /memory 核对。`;
    }
  }
  try {
    const items = JSON.parse(trimmed || '[]');
    if (Array.isArray(items)) {
      if (!items.length) return '当前聊天还没有存入长期记忆。';
      const lines = items.slice(0, 20).map(m => `#${m.id}${m.pinned ? '[核心]' : ''} (${m.category || 'auto'}): ${m.content}`);
      return `当前聊天的长期记忆（共 ${items.length} 条）：\n${lines.join('\n')}`;
    }
  } catch {}
  return trimmed || '当前聊天还没有存入长期记忆。';
}

export function updateEnvKey(envPath, key, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error('Invalid environment key');
  const target = resolve(envPath || '.env');
  mkdirSync(dirname(target), { recursive: true });
  const lock = target + '.settings.lock';
  writeFileSync(lock, '', { mode: 0o600, flag: 'wx' });
  try {
    updateLocked(target, key, value);
  } finally {
    unlinkSync(lock);
  }
  process.env[key] = String(value);
}

function updateLocked(target, key, value) {
  let source = '';
  let exists = false;
  try {
    const info = lstatSync(target);
    if (!info.isFile() || info.nlink !== 1 || info.size > 1024*1024) throw new Error('Unsafe environment file');
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(target));
    exists = true;
  }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const encoded = JSON.stringify(String(value));
  const replacement = `${key}=${encoded}`;
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  let replaced = false;
  const output = [];
  for (const line of lines) {
    if (!pattern.test(line)) { output.push(line); continue; }
    if (!replaced) output.push(replacement);
    replaced = true;
  }
  if (!replaced) {
    if (output.at(-1) === '') output.pop();
    output.push(replacement);
  }
  if (output.at(-1) !== '') output.push('');
  const temporary = `${target}.${randomUUID()}.tmp`;
  const contents = (source.startsWith('\uFEFF') ? '\uFEFF' : '') + output.join(newline);
  if (contents === source) return;
  const options = { encoding: 'utf8', mode: 0o600, flag: 'wx' };
  writeFileSync(temporary, contents, options);
  try {
    if (exists) writeFileSync(`${target}.${randomUUID()}.bak`, source, options);
    renameSync(temporary, target);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}


const LOCAL_HELP = '/本地帮助 · ' + localHelp + ' 管理员私聊可用 /private list 或 /private check <ID>。';
const HELP = [
  LOCAL_HELP,
  '/拉黑 @某人、/解除拉黑 @某人、/拉黑列表（仅限本群）',
  '/help 或 /帮助：命令列表',
  '/ping：在线状态、当前模型与驱动健康状态',
  '/status：运行状态', '/context：当前会话上下文', '/reset：重置当前会话',
  '/quota [default|today|24h|7d|all]：反重力剩余额度与 Token 消耗，私聊另含 Codex 额度（可直接发“获取额度”）（别名 /额度、/用量、/token；默认今日+近24小时）',
  '/总结 [条数或时间段]、/爬楼、/我的总结、/年度总结 · 群聊归档统计',
  '/哈气、/哈气开、/哈气关、/哈气状态、/hiss [on|off|status] · 哈气模式仅管理员可开关',
  '/表情搜 <关键词>、/表情统计 · 找表情和查库存',
  '/好感度 [qq|wx|昵称或ID]：群聊查自己，管理员私聊查看 QQ 与微信好感度数值（默认前20，别名 /affinity、/好感）',
  '/画图、/gpt画图、/image 描述（默认 GPT 画图，全员可用，无需审批）；/banana 描述（Nano Banana / Gemini）',
  '/codex 或 /gpt 问题、/neon 任务（管理员可直启，普通群友经审批后可在独立任务工作区联网检索、运行 Python 和生成文档，无宿主机运维权限）',
  '/model [模型名称|氦基米|helium-high|氢|氢基米|neon低|neon中|neon高|默认|default]：查看或设置当前会话模型，default 恢复全局默认',
  '/model global <模型名称>：修改全局默认模型',
  '/memory 或 /mem [list|del <数字编号>]：查看或删除当前会话长期记忆',
  '/memory add <内容> 或 /mem add <内容>：写入置顶核心长期记忆（管理员，最多500字）',
  '/记住 <内容> 或 /remember <内容>：快捷置顶记忆，换窗保留',
  '/表情 [status|list|packs|install <包ID>|del <ID|关键词|quoted|last>|remove <包ID>|on|off]：表情库管理（别名 /sticker；广场=packs，装包=install）',
  '/表情 steal on|off：自动偷图开关（别名 /表情 偷图 on|off）',
  '/存表情 [标签]：收藏并置顶引用、附带或最近 6 条消息中的表情或图片（别名 /savesticker）',
  '/group list|add <群ID>|del <群ID>：群白名单', '/dryrun on|off：发送演练开关',
  '/heartflow [on|off]：主动回复状态与开关', '/heartflow_reset [群ID]：重置指定群主动回复状态；仅有一个允许群时可省略群ID',
  '/chats：微信会话列表',
  '/neon <任务>：管理员请直接写出任务，普通群友需审批',
  '群内任务和文件审批：管理员回复「批准 #编号」或「拒绝审批 #编号」，也可引用审批提示回复同意或拒绝，10 分钟内有效'
].join('\n');

function format(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, (key, item) => {
    const field = key.replace(/[_-]/gu, '');
    const tokenStat = /(?:context|input|output|total|prompt|completion|cached|reasoning|remaining|used|max|min)tokens$|token(?:count|limit|usage|budget|estimate)$/iu.test(field);
    if (/secret|password|passwd|apikey|sshkey|privatekey|aeskey|credential|authorization|cookie/iu.test(field) || (/token/iu.test(field) && !tokenStat)) return '[redacted]';
    if (item instanceof Set) return [...item];
    if (item instanceof Map) return Object.fromEntries(item);
    if (typeof item === 'bigint') return String(item);
    return item;
  }, 2) ?? '无数据';
}

async function readSession(store, sessionKey) {
  if (typeof store?.getSession === 'function') return store.getSession(sessionKey);
  if (typeof store?.get === 'function') return store.get(sessionKey);
  return undefined;
}

function heartflowBrief(enabled, status = {}) {
  const number = value => Number.isFinite(value) ? value : '-';
  return 'Heartflow ' + (enabled ? '开启' : '关闭') +
    ' | 冷却 ' + number(status.cooldownLeftSec) + 's | 退避 ' + number(status.backoffLeftSec) +
    's | 回复密度 ' + number(status.densityCount) + '/' + number(status.densityMaxReplies) +
    ' | 阈值 ' + number(status.replyThreshold);
}

export async function groupAffinity(config, evt, runAffinityCli) {
  if (config.backend && !config.remoteEnabled && !runAffinityCli) return '未启用好感度服务。';
  return selfAffinity({
    platform: 'wx', senderId: evt.senderId, nickname: evt.senderName, chat: evt.chatId, isOwner: isAdminWx(config, evt.senderId),
    runAffinityCli: runAffinityCli ?? (args => runRemoteArgv(config, ['python3', config.agyServiceDir + '/affinity.py', ...args], 15_000)),
  });
}

export async function handleLocalCommand({ text, evt, sessionKey, config, store, wechatClient, getStatus, heartflow, envPath = '.env', onSessionReset, stickerVault = null, stickerContext = {}, lastSentStickerId = '', saveSticker = null, runAffinityCli = null, groupBlacklist, onBlock, getGroupRecent }) {
  const shortcut = marchShortcut(String(text ?? ''));
  if (shortcut) {
    if (!(evt && trustedOwner(config, evt) && (!evt.isGroup || evt.isAtSelf === true))) return '此命令仅限主人直接使用。';
    return config.toolsEnabled && config.marchScript ? runMarchShortcut(shortcut, config.marchScript) : null;
  }
  const match = normalizeBlacklistCommand(String(text ?? '').trim()).match(/^\/(\S+)(?:\s+([\s\S]*))?$/u);
  if (!match) return null;
  const command = match[1].toLowerCase();
  const argument = (match[2] ?? '').trim();
  const known = new Set(['help', '帮助', 'ping', 'quota', '额度', '用量', 'token', '好感度', 'affinity', '好感', 'memory', 'mem', '记住', 'remember', 'status', 'context', 'reset', 'model', 'group', 'dryrun', 'heartflow', 'heartflow_reset', 'chats', '表情', 'sticker', '存表情', 'savesticker']);
  const isBlacklist = blacklistCommands.includes('/' + command);
  if (!known.has(command) && !isBlacklist) return null;
  if (config.backend && !config.remoteEnabled &&
      (['quota', '额度', '用量', 'token', '记住', 'remember', 'memory', 'mem'].includes(command) ||
       (!runAffinityCli && ['好感度', 'affinity', '好感'].includes(command)))) {
    return '未启用远端服务。';
  }
  if (evt?.isGroup && !argument && ['好感度', 'affinity', '好感'].includes(command)) return groupAffinity(config, evt, runAffinityCli);
  if (!evt || !trustedOwner(config, evt)) return '此命令仅限管理员使用。';
  if (isBlacklist) {
    const mentions = evt.mentions || [];
    const selfMention = mentions.find(m => m.userId === evt.selfId);
    return runBlacklistCommand({
      command: '/' + command, argument, blacklist: groupBlacklist, groupId: evt.isGroup && evt.chatId,
      actorId: evt.senderId, selfId: evt.selfId, mentions, onBlock,
      mentionedSelf: selfMention && (!evt.text?.trimStart().startsWith('@') || argument === '@' + selfMention.name),
      quoted: { userId: evt.quotedSenderId, nickname: evt.quotedSenderName, isSelf: evt.isQuoteOfSelf },
      recent: () => getGroupRecent?.(sessionKey, 200) || wechatClient?.getRecent?.(sessionKey, 200) || [],
      isAdmin: id => isAdminWx(config, id, false), isExplicitId: id => /^wxid_[\w-]+$/.test(id),
    });
  }
  if (evt.isGroup && ['chats', 'context', 'dryrun'].includes(command)) return '请在管理员私聊中使用此命令。';
  const persist = (key, value) => updateEnvKey(envPath, key, value);
  try {
    switch (command) {
      case 'help':
      case '帮助': return config.remoteEnabled ? HELP : [
        LOCAL_HELP,
        '/ping、/status、/context、/reset、/model',
        '/group list|add|del、/拉黑 @某人、/解除拉黑 @某人、/拉黑列表',
        '/总结、/我的总结、/年度总结、/hiss、/heartflow',
        '/chats、/dryrun on|off（受启动权限限制）',
      ].join('\n');
      case 'ping': {
        const status = typeof getStatus === 'function' ? await getStatus() : {};
        let driver = '未知（未提供健康检查接口）';
        try {
          let health;
          if (typeof wechatClient?.getHealth === 'function') health = await wechatClient.getHealth();
          else if (typeof wechatClient?.health === 'function') health = await wechatClient.health();
          else if (typeof wechatClient?.getChats === 'function') {
            health = await wechatClient.getChats();
            driver = '连接正常（会话列表接口可达）';
          }
          if (health?.ok === false || health?.success === false || health?.healthy === false) driver = '异常';
          else if (health !== undefined && driver.startsWith('未知')) driver = health.dryRun ? '可达（演练）' : '可达';
        } catch {
          driver = '连接失败';
        }
        const session = await readSession(store, sessionKey);
        return `桥接器：${status?.stopping ? '正在停止' : '在线'}\n当前模型：${session?.model || config.model || DEFAULT_MODEL}\n驱动健康状态：${driver}`;
      }
      case 'quota':
      case '额度':
      case '用量':
      case 'token':
        return await queryQuota(argument, evt?.isGroup === false, (args, timeout) =>
          runRemoteArgv(config, ['python3', config.agyServiceDir + '/agy_stats.py', ...args], timeout), true);
      case '好感度':
      case 'affinity':
      case '好感': {
        const cli = typeof runAffinityCli === 'function'
          ? runAffinityCli
          : args => runRemoteArgv(config, ['python3', config.agyServiceDir + '/affinity.py', ...args], 15_000);
        return await affinityReply({
          authorized: Boolean(evt && trustedOwner(config, evt)),
          isPrivate: evt?.isGroup === false,
          argument,
          runAffinityCli: cli,
        });
      }
      case '记住':
      case 'remember':
        return await runMemoryCommand(config, sessionKey, 'add', argument);
      case 'memory':
      case 'mem': {
        const [rawAction = 'list', id, ...extra] = argument ? argument.split(/\s+/u) : [];
        const action = rawAction.toLowerCase();
        if (action === 'add') return await runMemoryCommand(config, sessionKey, 'add', argument.slice(rawAction.length).trim());
        if (action === 'list' && !id && !extra.length) return await runMemoryCommand(config, sessionKey, 'list');
        if (action === 'del' && /^\d+$/.test(id || '') && !extra.length) return await runMemoryCommand(config, sessionKey, 'delete', id);
        return '用法：/memory list | /memory add <内容> | /memory del <数字编号>（别名 /mem，快捷记事 /记住 或 /remember）';
      }
      case '存表情':
      case 'savesticker': {
        if (typeof saveSticker !== 'function') return '微信表情收藏功能尚未接入。';
        if (argument.length > 200 || /[\x00-\x1f\x7f]/u.test(argument)) return '标签最多 200 个字符，且不能包含控制字符。';
        const result = await saveSticker({ evt, sessionKey, userTags: argument, force: true, pinned: true });
        if (typeof result === 'string') return result;
        return result?.ok ? (result.status === 'duplicate' ? '表情已存在，已置顶并更新标签。' : '已收藏并置顶表情。') : '表情收藏失败。';
      }
      case '表情':
      case 'sticker': {
        if (!stickerVault) return '表情库尚未接入。';
        const parts = argument ? argument.split(/\s+/u) : [];
        const aliases = { '删除': 'del', '删': 'del', '删包': 'remove', '开关': 'toggle', '状态': 'status', '列表': 'list', '广场': 'packs', '装包': 'install', '偷图': 'steal' };
        const rawSub = (parts[0] || 'status').toLowerCase();
        const sub = aliases[rawSub] || rawSub;
        const value = parts[1];
        const packLabel = pack => typeof pack === 'string' ? pack : (pack.name || pack.id || pack.packId || '未知包');
        if (sub === 'status') {
          const stats = stickerVault.getStats();
          return [
            `表情发送：${stats.enabled ? '开启' : '关闭'}`,
            `自动偷图：${stats.stealEnabled ? '开启' : '关闭'}`,
            `共 ${stats.total} 张 | 收藏 ${stats.pinnedCount} | 偷图 ${stats.stolenCount}`,
            `已装表情包（${stats.packCount}）：${(stats.packs || []).map(packLabel).join('、') || '无'}`,
          ].join('\n');
        }
        if (sub === 'list') {
          if (value && (!/^\d+$/.test(value) || Number(value) < 1)) return '用法：/表情 list [正整数页码]';
          const result = stickerVault.listItems({ page: Number(value || 1), pageSize: 15 });
          const lines = result.items.map(item => `${String(item.id).slice(0, 12)}${item.pinned ? ' ★' : ''} [${item.packId || item.source || '本地'}] ${item.description || item.desc || '暂无描述'}`);
          return `表情库 ${result.page}/${result.totalPages} 页，共 ${result.total} 张\n${lines.join('\n') || '本页暂无表情'}`;
        }
        if (sub === 'del') {
          const target = stickerTarget({ evt, key: sessionKey, lastSentStickerId, ...stickerContext });
          return await target.remove(stickerVault, parts.slice(1).join(' '));
        }
        if (sub === 'packs') {
          if (parts.length > 1) return '用法：/表情 packs（别名：/表情 广场）';
          return format(await stickerVault.listCommunityPacks());
        }
        if (sub === 'install') {
          if (!value || parts.length !== 2) return '用法：/表情 install <packId>（别名：/表情 装包 <packId>）';
          const result = await stickerVault.installPack(value);
          if (result === false || result?.ok === false || result?.success === false) return `表情包 ${value} 安装失败：${format(result)}`;
          return `表情包 ${value} 安装完成。${result === undefined ? '' : `\n${format(result)}`}`;
        }
        if (sub === 'remove') {
          if (!value) return '用法：/表情 remove <packId>';
          const result = await stickerVault.removePack(value);
          return result?.ok ? `已移除表情包 ${value}，删除 ${result.removedCount} 张。` : '未找到已安装的表情包。';
        }
        if (sub === 'steal') {
          const toggle = String(value || '').toLowerCase();
          if (parts.length !== 2 || !['on', 'off'].includes(toggle)) return '用法：/表情 steal on|off（别名 /表情 偷图 on|off）';
          if (typeof stickerVault.setStealEnabled !== 'function') return '表情库暂不支持自动偷图开关。';
          await stickerVault.setStealEnabled(toggle === 'on');
          return `自动偷图已${toggle === 'on' ? '开启' : '关闭'}。`;
        }
        if (['on', 'off', 'toggle'].includes(sub)) {
          const toggle = (sub === 'on' || sub === 'off') ? sub : String(value || '').toLowerCase();
          if (!['on', 'off'].includes(toggle)) return '用法：/表情 on|off';
          await stickerVault.setEnabled(toggle === 'on');
          return `表情发送已${toggle === 'on' ? '开启' : '关闭'}。`;
        }
        return '用法：/表情 status | list [页码] | packs（广场） | install <包ID>（装包） | del <ID|关键词|quoted|last> | remove <包ID> | on|off | steal on|off（偷图）';
      }
      case 'status': {
        const status = typeof getStatus === 'function' ? await getStatus() : {
          model: config.model, heartflowEnabled: config.heartflowEnabled, maxConcurrency: config.maxConcurrency
        };
        return format(status);
      }
      case 'context': {
        const session = await readSession(store, sessionKey);
        const recent = wechatClient.getRecent(sessionKey, config.contextMaxMessages ?? 40);
        return format({ sessionKey, session: session ?? null, recent });
      }
      case 'reset': {
        if (typeof store?.resetSession === 'function') await store.resetSession(sessionKey);
        else if (typeof store?.reset === 'function') await store.reset(sessionKey);
        else if (typeof store?.delete === 'function') await store.delete(sessionKey);
        else return '会话存储未提供重置接口。';
        if (typeof onSessionReset === 'function') await onSessionReset(sessionKey);
        return '当前会话已重置。';
      }
      case 'model': {
        const session = await readSession(store, sessionKey) || {};
        if (!argument) return `当前模型：${session.model || config.model || DEFAULT_MODEL}`;
        const global = /^global(?:\s|$)/iu.test(argument);
        const value = global ? argument.slice(6).trim() : argument;
        if (!value) return '用法：/model global <模型名称>';
        if (!config.modelEnv) return '当前后端不支持通过微信切换模型。';
        const aliasKey = value.toLowerCase();
        const resolved = config.backend === 'agy' && Object.prototype.hasOwnProperty.call(MODEL_ALIASES, aliasKey) ? MODEL_ALIASES[aliasKey] : value;
        const useDefault = resolved.toLowerCase() === 'default';
        const model = useDefault ? (global ? config.defaultModel || DEFAULT_MODEL : config.model || DEFAULT_MODEL) : resolved;
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(model)) return '模型名称格式无效。';
        if (global) {
          const changed = config.model !== model;
          persist(config.modelEnv, model);
          config.model = model;
          if (changed && !session.model) await onSessionReset?.();
          return `全局默认模型已设置为：${model}`;
        }
        const updated = { ...session, model: useDefault ? null : model };
        if (typeof store?.setSession === 'function') await store.setSession(sessionKey, updated);
        else if (typeof store?.set === 'function') await store.set(sessionKey, updated);
        else if (typeof store?.upsert === 'function') await store.upsert(sessionKey, updated);
        else return '会话存储未提供模型设置接口。';
        await store.save?.();
        await onSessionReset?.();
        return useDefault ? `当前会话已恢复全局默认模型：${model}` : `模型已设置为：${model}`;
      }
      case 'group': {
        const [action, groupId, ...extra] = argument.split(/\s+/u);
        if (action === 'list' && !groupId) {
          return `群白名单：${[...(config.allowedGroups.allowAll ? ['*'] : []), ...config.allowedGroups.values].join(',') || '（空）'}`;
        }
        if (!['add', 'del'].includes(action) || !groupId || extra.length || (groupId !== '*' && !/^[^\s,，]+@chatroom$/u.test(groupId))) {
          return '用法：/group list | /group add <群ID或*> | /group del <群ID或*>';
        }
        const values = new Set(config.allowedGroups.values);
        let allowAll = config.allowedGroups.allowAll;
        if (groupId === '*') allowAll = action === 'add';
        else if (action === 'add') values.add(groupId);
        else values.delete(groupId);
        persist('WECHAT_ALLOWED_GROUPS', [...(allowAll ? ['*'] : []), ...values].join(','));
        config.allowedGroups.allowAll = allowAll;
        config.allowedGroups.values.clear();
        for (const id of values) config.allowedGroups.values.add(id);
        return `群白名单已更新：${[...(allowAll ? ['*'] : []), ...values].join(',') || '（空）'}`;
      }
      case 'dryrun': {
        if (!['on', 'off'].includes(argument.toLowerCase())) return '用法：/dryrun on|off';
        const enabled = argument.toLowerCase() === 'on';
        const result = await wechatClient.setDryRun(enabled);
        if (result?.ok === false || result?.success === false) return '驱动未接受演练设置。';
        return `发送演练已${enabled ? '开启' : '关闭'}。`;
      }
      case 'heartflow': {
        if (!argument) {
          const status = typeof heartflow?.getStatus === 'function' ? await heartflow.getStatus(sessionKey) : undefined;
          if (evt.isGroup) return heartflowBrief(config.heartflowEnabled, status || {});
          const fields = ['judgeModel', 'hasApiKey', 'replyThreshold', 'cooldownLeftSec', 'backoffLeftSec',
            'consecutiveFailures', 'densityCount', 'densityMaxReplies', 'proactiveReplyCount'];
          return format({ enabled: config.heartflowEnabled, status: Object.fromEntries(fields.map(key => [key, status?.[key]])) });
        }
        if (!['on', 'off'].includes(argument.toLowerCase())) return '用法：/heartflow [on|off]';
        const enabled = argument.toLowerCase() === 'on';
        persist('HEARTFLOW_ENABLED', enabled);
        config.heartflowEnabled = enabled;
        if (typeof heartflow?.setEnabled === 'function') await heartflow.setEnabled(enabled);
        return `主动回复已${enabled ? '开启' : '关闭'}。`;
      }
      case 'heartflow_reset': {
        let groupId = argument || (evt?.isGroup ? evt.chatId : '');
        const allowedGroups = config.allowedGroups;
        if (!groupId && !allowedGroups?.allowAll && allowedGroups?.values?.size === 1) {
          groupId = [...allowedGroups.values][0];
        }
        if (!groupId || !/^[^\s,，]+@chatroom$/u.test(groupId)) return '用法：/heartflow_reset [群ID]；请指定群ID，或仅保留一个允许群。';
        const groupKey = `wx_group:${groupId}`;
        if (typeof heartflow?.resetSession === 'function') await heartflow.resetSession(groupKey);
        else if (typeof heartflow?.reset === 'function') await heartflow.reset(groupKey);
        else return '主动回复组件未提供重置接口。';
        return `群 ${groupId} 主动回复状态已重置。`;
      }
      case 'chats': return format(await wechatClient.getChats());
      default: return null;
    }
  } catch {
    return '命令执行失败，请检查组件接口、驱动连接或配置文件权限；部分更改可能已生效，请用状态命令核实。';
  }
}

// Keep member actions separate from admin receipts, including in mixed batches.
export async function executeChatControls({ controls, direct, evt, key, modes, vault, stickerContext, allowHiss = false }) {
  if (!direct || !evt || evt.pat || evt.isPatTrigger) return '';
  const actions = controls.filter(isChatControl);
  const hiss = allowHiss === true ? actions.findLast(c => c.action === 'hiss') : null;
  if (hiss) modes.command(key, '/hiss ' + hiss.args[0], { authorized: true });
  if (!actions.some(c => c.action === 'sticker')) return '';
  return recommendSticker(vault, { ...stickerContext, evt, key });
}

export async function executeControlDirectives({ controls, evt, sessionKey, config, store, wechatClient, getStatus, heartflow, envPath = '.env', onSessionReset, stickerVault = null, saveSticker = null, stickerContext = {}, lastSentStickerId = '' }) {
  if (!Array.isArray(controls) || !controls.length) return [];
  if (!evt || !trustedOwner(config, evt)) return [];
  const results = [];
  for (const ctrl of controls.slice(0, 5)) {
    if (isChatControl(ctrl)) continue;
    const action = String(ctrl?.action || '').toLowerCase();
    const args = Array.isArray(ctrl?.args) ? ctrl.args : [];
    const sticker = stickerCommand(ctrl, Boolean(evt.quotedServerId || evt.quotedText || evt.quotedAttachment || evt.isQuoteOfSelf));
    if (sticker === '') {
      results.push('表情操作失败：参数无效。');
      continue;
    }
    let cmdText = sticker;
    if (action === 'memory_add' || action === 'remember') {
      if (!args.length || !args.every(arg => typeof arg === 'string')) continue;
      const content = args.join(' ').trim();
      if (!content || /\[(?:CTRL|NEON_REQ)\s*:/iu.test(content)) continue;
      cmdText = `/memory add ${content}`;
    } else if (action === 'memory_del') {
      if (args.length !== 1 || typeof args[0] !== 'string' || !/^\d+$/u.test(args[0])) continue;
      cmdText = `/memory del ${args[0]}`;
    }
    else if (action === 'reset' || action === 'reset_context') cmdText = '/reset';
    else if (action === 'heartflow_on') cmdText = '/heartflow on';
    else if (action === 'heartflow_off') cmdText = '/heartflow off';
    else if (action === 'heartflow_reset') cmdText = args[0] ? `/heartflow_reset ${args[0]}` : '/heartflow_reset';
    else if (action === 'heartflow_status') cmdText = '/heartflow';
    else if (action === 'group_add' && args[0]) cmdText = `/group add ${args[0]}`;
    else if (action === 'group_del' && args[0]) cmdText = `/group del ${args[0]}`;
    else if (action === 'group_list') cmdText = '/group list';
    else if (action === 'model' && args[0]) cmdText = `/model ${args[0]}`;
    else if (action === 'status') cmdText = '/status';
    else if (action === 'context') cmdText = '/context';
    else if (['quota', '额度', '用量', 'token'].includes(action)) {
      const rawWindow = Array.isArray(ctrl?.args) ? ctrl.args.join(' ') : String(ctrl?.args ?? '');
      cmdText = `/quota ${rawWindow}`.trim();
    }
    else if (action === 'help') cmdText = '/help';
    if (!cmdText) continue;
    const out = await handleLocalCommand({
      text: cmdText, evt, sessionKey, config, store, wechatClient,
      getStatus, heartflow, envPath, onSessionReset, stickerVault, saveSticker, stickerContext, lastSentStickerId
    });
    if (out) results.push(out);
  }
  return results;
}

export function trustedOwner(config, evt) {
  const helper = !evt.isGroup && evt.chatId === 'filehelper' && evt.isFileHelper === true;
  return isAdminWx(config, evt.senderId, helper) &&
    (!helper || evt.senderId === 'filehelper' || (evt.isSelf && evt.senderId === evt.selfId)) &&
    (evt.isGroup || helper || evt.chatId === evt.senderId) && !evt.isPaymentDirect && !evt.wcpay &&
    !evt.pat && evt.isPatTrigger !== true;
}

export function adminTurn(config, messages, direct, approvedMedia = false) {
  if (!direct || approvedMedia || !messages.length) return false;
  // Pat / tickle events never grant admin operations, whoever the patter is.
  if (messages.some(item => item?.isPatTrigger === true || (item?.pat && typeof item.pat === 'object'))) return false;
  const first = messages[0];
  return messages.every(item => item.chatId === first.chatId && item.isGroup === first.isGroup &&
    item.senderId === first.senderId && trustedOwner(config, item));
}

export function mixedGroupControls(config, batch, direct, approvedMedia = false) {
  if (!direct || approvedMedia || !batch[0]?.isGroup ||
      batch.some(m => !m.isGroup || m.chatId !== batch[0].chatId || m.pat || m.isPatTrigger)) return null;
  const owners = batch.filter(evt => trustedOwner(config, evt));
  if (owners.length === batch.length) return null;
  return mixedStickerScope(owners.filter(m => m.isAtSelf || m.isQuoteOfSelf).reverse());
}
