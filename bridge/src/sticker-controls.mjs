import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const stickerDiscipline = '只按管理员本人当前正文管理表情。删除刚才或上一张用 [CTRL:sticker del last]，引用、附图或刚发图要求删除或以后别发用 [CTRL:sticker del quoted]，指定目标用 [CTRL:sticker del <ID或关键词>]。发图或引用图要求添加到表情库、收藏时用 [CTRL:sticker add <可选标签>]。必须附对应标签，严禁只说“删掉了”或“存好了”，以桥接器回执为准。';
export const mixedNotice = '这批消息里还有其他群友的发言，部分操作未执行。请单独再 @ 我一次。';
const actions = new Set(['sticker', 'sticker_del', 'delete_sticker', 'sticker_add', 'savesticker', '存表情']);
const add = /^(?:add|save|收藏|添加)$/iu;
const del = /^(?:del|删除|删)$/iu;
const pointing = /^(?:quoted|引用|这个|这张|那张|这张图|这个表情|图|当前)$/iu;
const latest = /^(?:last|latest|最近|刚才|上一个)$/iu;
const STICKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u;
const usage = '用法：/表情 del <ID或唯一前缀|关键词|quoted|last>';

export function stickerCommand(ctrl, hasQuote) {
  const action = String(ctrl?.action || '').toLowerCase();
  if (!actions.has(action)) return null;
  const args = ctrl.args ?? [];
  if (!Array.isArray(args) || !Array.from(args).every(a => typeof a === 'string' && a.trim() && !/[\x00-\x1f\x7f]/u.test(a))) return '';
  const [sub, ...rest] = args;
  if (action === 'sticker_del' || action === 'delete_sticker') {
    return `/sticker del ${args.join(' ') || (hasQuote ? 'quoted' : 'last')}`;
  }
  if (action !== 'sticker' || add.test(sub)) return `/savesticker ${(action === 'sticker' ? rest : args).join(' ')}`.trim();
  if (del.test(sub)) return `/sticker del ${rest.join(' ')}`.trim();
  return `/sticker ${args.join(' ')}`.trim();
}

// The caller verifies identity, route and direct addressing before selecting an owner.
export function mixedStickerScope(directOwners) {
  const remove = /删|移除|拉黑|别再?发|不要再?发|禁发|\bdel(?:ete)?\b/iu;
  const save = /收藏|存一下|存进|存起来|存下|存表情|保存|加上|加进|添加|加入|收进|偷图|\badd\b|\bsave\b/iu;
  const owner = directOwners.find(({ text }) => {
    if (!text || /(?:别|不要|不用|不许)(?:再)?(?:删|存|收藏|添加)/u.test(text)) return false;
    if (!/表情|sticker/iu.test(text) && /记忆|记住|白名单|群号|模型|权限|文件|好友|群聊|配置/u.test(text)) return false;
    return remove.test(text) || save.test(text);
  });
  if (!directOwners.length) return null;
  return {
    owner,
    allows(ctrl) {
      if (!owner) return false;
      const command = stickerCommand(ctrl, false) || '';
      if (save.test(owner.text) && /^\/savesticker(?: |$)/u.test(command)) return true;
      if (!remove.test(owner.text) || !command.startsWith('/sticker del ')) return false;
      const target = command.slice('/sticker del '.length);
      // A bystander's ID or description cannot redirect a deictic request.
      return pointing.test(target) || latest.test(target) || owner.text.includes(target);
    },
  };
}

const attachments = item => [item?.sentImages, item?.attachments].filter(Array.isArray).flat();
const isMedia = att => ['image', 'sticker', 'marketface', 'mface', '3'].includes(String(att?.type).toLowerCase());
function stickerId(item) {
  const id = attachments(item).map(a => a?.vaultId || a?.data?.vaultId).find(v => typeof v === 'string' && STICKER_ID_RE.test(v));
  return id || String(item?.text || '').match(/\[表情包 id=([A-Za-z0-9_-]+)/u)?.[1] || '';
}

export function resolveLastSentStickerId(lastSentStickers, messageArchive, key) {
  const cached = lastSentStickers?.get(key);
  if (cached) return cached;
  try {
    const recent = messageArchive?.getRecent(key, 50) || [];
    return stickerId(recent.findLast(m => m.isSelf && !m.recalled && stickerId(m)));
  } catch { return ''; }
}

export function stickerQuote(evt, quoted, archive, key) {
  quoted ??= evt.quoted;
  const ref = evt.quotedServerId || evt.quotedAttachment?.svrId || evt.replyId || quoted?.messageId;
  let record;
  if (ref) {
    try {
      record = archive?.getByServerId?.(key, String(ref)) || archive?.getByMessageId?.(key, String(ref));
    } catch {}
  }
  const live = quoted || { text: evt.quotedText, attachments: evt.quotedAttachment ? [evt.quotedAttachment] : [] };
  const present = Boolean(ref || quoted || evt.quotedText || evt.quotedAttachment || evt.isQuoteOfSelf);
  const isSelf = record?.isSelf ?? quoted?.isSelf ?? evt.isQuoteOfSelf;
  const id = isSelf === false ? '' : stickerId(record) || stickerId(live);
  return { present, id, record, media: [...attachments(live), ...attachments(record)].filter(isMedia) };
}

// Only descriptors read from the trusted outbound archive can name a local file.
async function readArchived(att) {
  const file = await open(att.localPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 5 * 1024 * 1024) return null;
    const buffer = await file.readFile();
    return digest(buffer) === att.sha256 ? { buffer } : null;
  } finally { await file.close(); }
}
const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const sender = m => String(m.senderId ?? m.userId ?? '');
const timestamp = m => {
  const t = Number(m.timestamp || m.time || 0);
  return t && t < 1e12 ? t * 1000 : t;
};

export function stickerTarget({ evt, key, quoted, messageArchive, lastSentStickers, lastSentStickerId, getRecent, fetchImage, signal, mixed = false }) {
  const quote = stickerQuote(evt, quoted, messageArchive, key);
  const current = attachments(evt).filter(isMedia);
  const quotedSender = sender(quote.record || quoted || {}) || evt.quotedSenderId;
  const foreignQuote = mixed && quotedSender && quotedSender !== sender(evt) &&
    !(quote.record?.isSelf || quoted?.isSelf || evt.isQuoteOfSelf);
  const recentMedia = deleting => {
    if (mixed || !getRecent) return [];
    const recent = getRecent(key, 7) || [];
    const index = recent.findIndex(m => evt.messageId != null && String(m.messageId) === String(evt.messageId));
    const before = recent.slice(0, index < 0 ? recent.length : index).slice(-6).reverse();
    for (const m of before) {
      if (m.recalled || m.isSelf || (sender(m) && sender(m) !== sender(evt))) continue;
      const age = (timestamp(evt) || Date.now()) - timestamp(m);
      if (age < 0 || (deleting && (!sender(m) || age > 60_000))) continue;
      const media = attachments(m).filter(isMedia).map(att =>
        m.serverId && !att.svrId ? { ...att, svrId: m.serverId } : att);
      if (media.length || deleting) return media;
    }
    return [];
  };
  async function image(deleting = false) {
    const quotedMedia = foreignQuote ? [] : quote.media;
    const candidates = deleting ? [...quotedMedia, ...current] : [...current, ...quotedMedia];
    if (!candidates.length && !quote.present) candidates.push(...recentMedia(deleting));
    for (const att of candidates) {
      try {
        const trusted = quote.record?.isSelf && att.archiveLocal && attachments(quote.record).includes(att);
        const result = trusted ? await readArchived(att) : await fetchImage(att, quote.media.includes(att));
        if (result?.buffer?.length) return { att, ...result };
      } catch { signal?.throwIfAborted(); }
    }
    return candidates.length ? { unavailable: true } : null;
  }
  async function remove(vault, target) {
    if (!target) return usage;
    const pointer = pointing.test(target);
    const last = latest.test(target);
    let id = target;
    let result;
    if (pointer || last) {
      id = foreignQuote ? '' : quote.id;
      if (!id && (pointer || quote.present)) {
        const media = await image(true);
        signal?.throwIfAborted();
        if (media?.buffer) {
          id = digest(media.buffer);
          result = await vault.deleteByHash(id, { blockReSteal: true, blockIfMissing: true });
        } else if (media || quote.present) {
          return '删除失败：无法识别指定图片，请重新发送或提供表情 ID。';
        }
      }
      if (!result && !id) {
        id = lastSentStickerId || resolveLastSentStickerId(lastSentStickers, messageArchive, key);
        if (!id) return '当前会话没有最近发过的表情记录。';
      }
    } else if (!STICKER_ID_RE.test(target)) {
      const matches = await vault.searchItems(target, { limit: 6 });
      if (!matches.length) return '未找到匹配的表情，请换个关键词或指定 ID。';
      if (matches.length > 1 && !(matches[0].score === 3 && matches[1].score < 3)) {
        const lines = matches.slice(0, 5).map((m, i) => `${i + 1}. ${m.id.slice(0, 12)}: ${label(m)}`);
        return ['找到多张匹配的表情，请指定要删除的 ID。', ...lines].join('\n');
      }
      id = matches[0].id;
    }
    signal?.throwIfAborted();
    result ??= await vault.deleteItem(id, { blockReSteal: true });
    if (!result?.ok) return '删除失败：ID 不存在或前缀不唯一，请提供完整 ID。';
    const removedId = result.item?.id || result.sha256 || id;
    const cached = lastSentStickers?.get(key);
    if (cached && (cached === removedId || cached === result.item?.sha256 || removedId.startsWith(cached) || (!result.item && cached.startsWith(removedId)))) lastSentStickers.delete(key);
    const suffix = result.blocked ? '，不会再自动偷回这张图' : '';
    const status = result.alreadyAbsent ? '表情已不在库中' : '已永久删除表情';
    const desc = label(result.item);
    return `${status} ${removedId.slice(0, 12)}${desc ? ' ' + desc : ''}${suffix}。`;
  }
  return { image, remove };
}

function label(item) {
  return String(item?.desc || '').replace(/[\r\n|[\]]/gu, ' ').trim().slice(0, 60);
}
