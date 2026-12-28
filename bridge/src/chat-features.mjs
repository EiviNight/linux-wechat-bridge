import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { summaryIntent, summarizeArchive } from './chat-summary.mjs';
import { stickerTarget, resolveLastSentStickerId } from './sticker-controls.mjs';

export const HISS_PROMPT = '本会话已启用哈气模式。用简短、诙谐的反问表达不同意见，尊重对方，避免人身攻击。';

export class HissModes {
  constructor(filename) {
    this.filename = filename;
    this.active = new Set();
    try {
      this.active = new Set(JSON.parse(fs.readFileSync(filename, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn('读取哈气状态失败');
    }
  }
  prompt(key) { return this.active.has(key) ? HISS_PROMPT : ''; }
  command(key, text, { authorized = true } = {}) {
    const m = text.match(/^\/(?:哈气(开|关|状态)?|hiss(?:\s+(on|off|status))?)$/i);
    if (!m) return '';
    const action = (m[1] || m[2] || '').toLowerCase();
    if (!['状态','status'].includes(action)) {
      if (authorized !== true) return '哈气模式只能由管理员开关。';
      const next = new Set(this.active);
      if (action ? ['开','on'].includes(action) : !next.has(key)) next.add(key);
      else next.delete(key);
      const tmp = this.filename + '.' + randomUUID();
      try {
        fs.mkdirSync(path.dirname(this.filename), { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify([...next]), { mode: 0o600 });
        fs.renameSync(tmp, this.filename);
        this.active = next;
      } catch {
        fs.rmSync(tmp, { force: true });
        return '没能保存哈气开关，状态未变。';
      }
    }
    return this.active.has(key) ? '哈气模式已开启。' : '哈气模式已关闭。';
  }
}

const publicText = value => String(value || '').replace(/wxid_[\w-]+|\d{5,}|[\[\]\r\n]/gi, '').slice(0, 80);
const cooldowns = new WeakMap();
export async function recommendSticker(vault, options, owner = false, now = Date.now()) {
  if (!vault?.stealSticker) return '表情库暂时不可用。';
  const uid = String(options.evt.userId ?? options.evt.senderId);
  let times = cooldowns.get(vault);
  if (!times) cooldowns.set(vault, times = new Map());
  for (const [id, until] of times) if (until <= now) times.delete(id);
  if (!owner && times.has(uid)) return '请稍后再试，一分钟限一张。';
  if (!owner) times.set(uid, now + 60000);
  try {
    const fetched = await stickerTarget({ ...options, getRecent: undefined }).image();
    if (!fetched?.buffer) {
      times.delete(uid);
      return '附上或引用一张能下载的图再投喂我。';
    }
    const result = await vault.stealSticker({ ...fetched, sessionKey: options.key,
      force: false, pinned: owner, recommended: true });
    if (result.status === 'blocked') return '这张已被管理员移出表情库啦。';
    if (result.status === 'duplicate') return '这张已经在表情库里了。';
    return result.ok ? '' : '这张没能收进表情库。';
  } catch { return '没能读到这张图，换一张试试。'; }
}

export function stickerInfo(vault, query, lastId) {
  const stats = vault.getStats();
  const found = vault.search(query);
  const describe = item => publicText(item.desc) + '（' + stickerSource(item) + '）';
  const last = lastId && vault.items?.find(item => item.id.startsWith(lastId));
  const packs = (stats.packs || []).slice(0, 10).map(p => publicText(p.name || p.id)).join('、');
  const info = ['表情库共' + stats.total + '张，偷图和收藏' + stats.stolenCount + '张',
    packs && '自带包 ' + packs, last && '本会话最近发送 ' + describe(last),
    found.length ? '候选 ' + found.map(x => describe(x.item)).join('、') : '没有找到匹配的表情'].filter(Boolean).join('。');
  return { info, match: found[0] };
}

function stickerSource(item) {
  return ['群友投喂','管理员收藏','自带表情包','群里顺手摸的'].includes(item.originLabel)
    ? item.originLabel : item.source === 'stolen' ? '群里顺手摸的' : '自带表情包';
}

export function queryStickers(vault, action, query, lastId) {
  const describe = item => ({ description: publicText(item.desc), source: stickerSource(item) });
  if (action === 'search') return { candidates: vault.search(query || '').slice(0, 10).map(x => describe(x.item)) };
  if (action === 'last_source') {
    vault.getStats(); // Refresh the local index after external changes.
    const item = lastId && vault.items.find(x => x.id.startsWith(lastId));
    return { last: item ? describe(item) : null };
  }
  if (action !== 'stats') throw new Error('Invalid action');
  const stats = vault.getStats();
  return { total: stats.total, stolen: stats.stolenCount,
    packs: (stats.packs || []).map(p => publicText(p.name || p.id)) };
}

export function chatFeature({ evt, key, text, modes, archive, affinity, vault, stickerOptions, owner = false }) {
  if (!text.startsWith('/')) return null;
  const reply = modes.command(key, text, { authorized: owner === true });
  if (reply) return { reply };
  if (evt.isGroup && /^\/(?:好感度?|affinity)$/i.test(text)) return affinity().then(reply => ({ reply }));
  const summary = evt.isGroup && summaryIntent(text, evt.senderId ?? evt.userId);
  if (summary) {
    const target = evt.mentions?.map(x => x.userId ?? x).find(id => id && id !== evt.selfId);
    if (target && !text.startsWith('/我的总结')) summary.targetUser = String(target);
    try {
      return { context: summarizeArchive(archive, key, { ...summary, exclude: evt.messageId }).prompt };
    } catch { return { reply: '暂时读不到本群归档。' }; }
  }
  const find = text.match(/^\/表情搜(?:\s+(.+))?$/);
  if (vault && (find || text === '/表情统计')) {
    const last = resolveLastSentStickerId(stickerOptions?.lastSentStickers, archive, key);
    const { info, match } = stickerInfo(vault, find?.[1]?.trim() || '', last);
    return { reply: info, preview: find && match };
  }
  return null;
}
