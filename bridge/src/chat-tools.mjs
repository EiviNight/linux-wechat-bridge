import { summarizeArchive } from './chat-summary.mjs';
import { queryStickers } from './chat-features.mjs';
import { resolveLastSentStickerId } from './sticker-controls.mjs';

export async function chatTool(request, { platform, allowed, archive, vault, lastSentStickers, avatar, forward }) {
  const { session_key: key, action, args = {} } = request || {};
  const pattern = platform === 'wx' ? /^wx_(group|private):([\w.-]{1,128}(?:@chatroom)?)$/ : /^(group|private):(\d{1,20})$/;
  const match = typeof key === 'string' && pattern.exec(key);
  if (!match || (platform === 'wx' && (match[1] === 'group') !== match[2].endsWith('@chatroom')) ||
      !allowed(match[1], match[2]) || !args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '无效会话或参数' };
  }
  try {
    switch (action) {
      case 'chat_summary': {
        const { prompt, ...stats } = summarizeArchive(archive, key, {
          count: args.count, days: args.days, period: args.period, targetUser: args.target_user,
        });
        return stats.total ? { ok: true, ...stats } : { ok: true, ...stats, note: prompt };
      }
      case 'get_user_avatar': {
        const id = args.target_user_id?.trim() || '';
        const name = args.target_name?.trim().replace(/^@/, '') || '';
        const { buffer, displayName } = await avatar(key, id, name);
        if (!buffer?.length || buffer.length > 8388608) throw new Error();
        return { ok: true, image_base64: buffer.toString('base64'),
          display_name: String(displayName || '').replace(/wxid_[\w-]+|\d{5,}|[\[\]\r\n]/gi, '').slice(0, 64) || '用户' };
      }
      case 'sticker_vault_query': {
        const last = resolveLastSentStickerId(lastSentStickers, archive, key);
        return { ok: true, ...queryStickers(vault, args.action, args.query, last) };
      }
      case 'get_recent_forward': {
        const content = await forward(key);
        return { ok: true, content: content?.slice(0, 14000) || '' };
      }
      default: return { ok: false, error: '未知工具' };
    }
  } catch {
    return { ok: false, error: '暂时无法读取当前会话的数据' };
  }
}

export function recentForward(archive, key, now = Date.now()) {
  for (const row of archive.summaryRows(key, { start: now - 600000, end: now + 1 })) {
    if (row.isSelf) continue;
    if (key.startsWith('wx_') ? row.text.startsWith('[合并转发: ') :
        row.attachments.some(a => a.type === 'forward')) return row;
  }
}
