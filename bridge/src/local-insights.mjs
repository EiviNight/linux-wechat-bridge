import { summaryWindow } from './chat-summary.mjs';

export const localQuery = /^\/(本地帮助|我的统计|统计|stats|引用信息|转发概览|群策略|private)(?:\s+([\s\S]*))?$/iu;
export const localHelp = '/我的统计、/统计 或 /stats [今天|昨天|条数]，引用原消息后用 /引用信息 或 /转发概览。群内需 @，全群统计和 /群策略 仅限桥接管理员。';
const forward = /^\[合并转发: [^\n]*\](?:\n|$)/u;
const unavailable = '请引用本会话中可核验、未撤回的原消息。';

// Only output fixed labels and counts. Never replay a quoted command, display
// a sender, infer a missing reference or follow links from a forwarded record.
function describe(row, overview) {
  const body = String(row.text || '');
  if (overview && forward.test(body)) {
    const lines = body.split('\n').slice(1,41);
    const count = tag => lines.filter(line => line.endsWith(': ['+tag+']')).length;
    const clipped = /…（(?:另有\d+条未显示|本条已截断)）$/u.test(body);
    return '合并转发文本概览，显示 '+lines.length+' 行'+(clipped?'（有截断）':'')+
      '。图片标记 '+count('图片')+'，视频 '+count('视频')+'，语音 '+count('语音')+'，嵌套转发 '+count('嵌套转发')+'。';
  }
  if (overview) return '该引用没有可识别的合并转发文本。';
  return '本会话引用已匹配。正文 '+Array.from(body).length+' 字符，附件 '+row.attachments.length+
    ' 个，'+(row.quotedId ? '另含引用。' : '未见下级引用。');
}

export function localReport(match, {evt, key, archive, owner, blocked, config, blacklist}) {
  const [,cmd,arg] = match;
  try {
    if (cmd === '本地帮助') return localHelp + (owner && !evt.isGroup ? ' 管理员私聊可用 /private list 或 /private check <ID>。' : '');
    if (cmd.toLowerCase() === 'private') {
      if (!owner || evt.isGroup) return '仅限桥接管理员在私聊中检查私聊名单。';
      const {values, allowAll} = config.allowedPrivate;
      if (!arg || arg === 'list') return '私聊白名单有 '+values.size+' 个精确 ID，全量放行'+(allowAll?'已开启。':'已关闭。');
      const id = /^check\s+([\w.-]{1,128})$/u.exec(arg)?.[1];
      if (!id) return '只读检查可用 /private list 或 /private check <ID>，修改请用本机设置。';
      return allowAll || values.has(id) ? '私聊名单允许处理该目标。' : '私聊名单未放行该目标。';
    }
    if (cmd === '群策略') {
      if (!owner || !evt.isGroup || arg) return '请由桥接管理员在本群直接 @ 并发送 /群策略。';
      const limits = config.groupReplyLimitEnabled
        ? '冷却 '+config.groupReplyCooldownSec+' 秒，每小时 '+config.groupMaxRepliesPerHour+' 轮（0 表示不限）'
        : '未启用普通群对话限流';
      return '本群桥接策略，'+limits+'。本地屏蔽 '+blacklist.list(evt.chatId).length+' 名成员。';
    }
    if (archive.enabled === false) return '本会话归档暂不可用。';
    if (cmd === '引用信息' || cmd === '转发概览') {
      const id = evt.quotedServerId;
      if (arg || evt.quotedUnavailable || evt.quotedRevoked || typeof id !== 'string' ||
          !/^[1-9]\d{0,19}$/u.test(id) || BigInt(id) >= 2n**64n ||
          (evt.quotedAttachment?.svrId && evt.quotedAttachment.svrId !== id)) return unavailable;
      const row = archive.getByServerId(key,id);
      if (!row || row.sessionKey !== key || row.serverId !== id || !row.userId || row.recalled ||
          (evt.quotedSenderId && row.userId !== evt.quotedSenderId) || blocked(row.userId)) return unavailable;
      return describe(row, cmd==='转发概览');
    }
    const mine = cmd === '我的统计';
    if (evt.isGroup && !mine && !owner) return '群统计仅限桥接管理员。可用 /我的统计 查看自己的消息数。';
    const n = /^([1-9]\d{0,2})条?$/u.exec(arg || '');
    if (arg && !['今天','昨天'].includes(arg) && (!n || Number(n[1]) > 500))
      return '用法为 /统计 或 /我的统计，后接 今天、昨天 或 1 至 500 条。';
    const count = n ? Number(n[1]) : arg ? 500 : 100;
    const period = arg==='今天' ? 'today' : arg==='昨天' ? 'yesterday' : undefined;
    const window = summaryWindow({count,period,exclude:evt.messageId,targetUser:mine ? evt.senderId : ''});
    let total=0, replies=0, media=0, records=0;
    for (const row of archive.summaryRows(key,window)) {
      if (row.recalled || blocked(row.userId) || (mine && row.userId!==evt.senderId)) continue;
      total++;
      if (row.quotedId) replies++;
      media+=row.attachments.length;
      if (forward.test(row.text)) records++;
    }
    return (mine?'本人':'本会话')+(period?' '+arg+'（上海时间）':'')+'最近 '+count+' 条归档中，可统计 '+total+
      ' 条，含引用 '+replies+' 条，附件 '+media+' 个，合并转发文本 '+records+' 条。';
  } catch { return '本会话归档暂不可用。'; }
}
