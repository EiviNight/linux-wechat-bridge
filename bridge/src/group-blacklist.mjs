import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export class GroupBlacklist {
  #groups = Object.create(null);

  constructor(filePath = null) {
    this.filePath = filePath === ':memory:' ? null : filePath;
    if (!this.filePath) return;
    let data;
    try {
      data = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    if (data.version !== 1 || !data.groups || typeof data.groups !== 'object' || Array.isArray(data.groups)) {
      throw new Error('Invalid group blacklist');
    }
    for (const [groupId, users] of Object.entries(data.groups)) {
      this.#groups[groupId] = Object.assign(Object.create(null), users);
    }
  }

  // Publish changes in memory only after replacing the on-disk snapshot.
  #commit(groupId, users) {
    const groups = Object.assign(Object.create(null), this.#groups);
    if (Object.keys(users).length) groups[groupId] = users;
    else delete groups[groupId];
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, groups }, null, 2), { mode: 0o600 });
      renameSync(tmp, this.filePath);
    }
    this.#groups = groups;
  }

  isBlocked(groupId, userId) {
    return Boolean(this.#groups[groupId]?.[userId]);
  }

  add(groupId, userId, { name = '', blockedBy = '' } = {}) {
    userId = String(userId);
    const users = this.#groups[groupId];
    const existing = users?.[userId];
    name = String(name).trim();
    const entry = existing ? { ...existing } : { userId, name, blockedAt: Date.now(), blockedBy: String(blockedBy) };
    if (existing && name && name !== userId) entry.name = name;
    if (!existing || entry.name !== existing.name) {
      this.#commit(groupId, Object.assign(Object.create(null), users, { [userId]: entry }));
    }
    return { added: !existing, entry: { ...entry } };
  }

  remove(groupId, userId) {
    const users = this.#groups[groupId];
    const entry = users?.[userId];
    if (!entry) return { removed: false, entry: null };
    const remaining = Object.assign(Object.create(null), users);
    delete remaining[userId];
    this.#commit(groupId, remaining);
    return { removed: true, entry: { ...entry } };
  }

  list(groupId) {
    return Object.values(this.#groups[groupId] || {}).map(entry => ({ ...entry }))
      .sort((a, b) => a.blockedAt - b.blockedAt);
  }

  findByName(groupId, query) {
    const name = String(query).trim();
    return this.list(groupId).filter(entry => name && entry.name === name);
  }
}

export const blacklistCommands = [
  '/拉黑', '/block', '/ban', '/解除拉黑', '/取消拉黑', '/unblock', '/unban', '/拉黑列表',
];

export function normalizeBlacklistCommand(text) {
  // A platform may place an @ segment directly after the slash command.
  const at = text.indexOf('@');
  return at > 0 && blacklistCommands.includes(text.slice(0, at).toLowerCase())
    ? text.slice(0, at) + ' ' + text.slice(at) : text;
}

const usage = '用法：/拉黑 @某人（或 /拉黑 <用户ID>，也可引用对方消息发 /拉黑）；解除用 /解除拉黑 @某人；查看用 /拉黑列表';
const protectedTarget = '无法拉黑管理员或机器人自己。';
export function publicNickname(name, id) {
  const clean = String(name || '').normalize('NFKC')
    .replace(/[\p{C}\s@<>\[\]「」【】]+/gu, ' ').trim();
  if (!clean || (id && clean.includes(String(id))) || /wxid_|\d{5,}|@chatroom/iu.test(clean)) return '群友';
  return clean.slice(0, 48);
}
const label = ({ userId, name }, index) => publicNickname(name, userId) + ' #' + (index + 1);
const everyone = id => /^(?:all|notify@all|所有人|全体成员)$/i.test(id);

// Called only by the two authenticated local slash-command handlers.
export function runBlacklistCommand({
  command, argument, blacklist, groupId, actorId, selfId, mentions, quoted, recent,
  isAdmin, isExplicitId, onBlock, mentionedSelf,
}) {
  if (!groupId) return '请在目标群聊中使用 /拉黑 @某人、/解除拉黑 @某人 或 /拉黑列表。';
  if (!blacklist) return '群拉黑列表不可用。';
  const unblock = ['/解除拉黑', '/取消拉黑', '/unblock', '/unban'].includes(command);
  const targets = new Map();
  for (const { userId, name } of mentions) {
    if (userId && userId !== selfId) targets.set(userId, name);
  }
  if (command === '/拉黑列表' || (!unblock && !targets.size && /^list$/i.test(argument))) {
    const entries = blacklist.list(groupId);
    return entries.length ? '本群拉黑列表：\n' + entries.map(label).join('\n') : '本群拉黑列表为空。';
  }

  if (!targets.size && mentionedSelf && (!argument || argument.startsWith('@'))) return protectedTarget;
  const query = argument.replace(/^@/, '').trim();
  const known = new Map();
  const matches = new Map();
  for (const row of recent()) {
    const id = String(row.userId || row.senderId || '');
    if (!id || row.isSelf || row.recalled) continue;
    const name = String(row.nickname || row.senderName || '').trim();
    if ((name && name !== id) || !known.has(id)) known.set(id, name);
    if (query && name === query) matches.set(id, name);
  }
  if (!targets.size && query) {
    if (everyone(query) || query === selfId || isAdmin(query) || isExplicitId(query) || known.has(query) ||
        (unblock && blacklist.isBlocked(groupId, query))) {
      targets.set(query, known.get(query));
    } else {
      if (unblock) {
        for (const entry of blacklist.findByName(groupId, query)) matches.set(entry.userId, entry.name);
      }
      if (matches.size > 1) {
        return '昵称重复，请直接 @ 或引用目标消息：\n' + [...matches].map(([userId, name], i) => label({ userId, name }, i)).join('\n');
      }
      if (!matches.size) return mentionedSelf ? protectedTarget : '未找到该群成员。' + usage;
      const [id, name] = matches.entries().next().value;
      targets.set(id, name);
    }
  }
  if (!targets.size && quoted?.isSelf) return protectedTarget;
  if (!targets.size && quoted?.userId) targets.set(String(quoted.userId), quoted.nickname);
  if (!targets.size) return usage;
  for (const id of targets.keys()) {
    if (everyone(id) || (!unblock && (id === selfId || isAdmin(id)))) return protectedTarget;
  }

  const replies = [];
  for (const [userId, display] of targets) {
    const name = display && display !== userId ? display : known.get(userId) || '';
    try {
      if (unblock) {
        const { removed, entry } = blacklist.remove(groupId, userId);
        replies.push((removed ? '已解除拉黑：' : '未拉黑：') + label(entry || { userId, name }, replies.length));
      } else {
        const { added, entry } = blacklist.add(groupId, userId, { name, blockedBy: actorId });
        onBlock?.(userId);
        replies.push((added ? '已拉黑：' : '已在拉黑列表：') + label(entry, replies.length));
      }
    } catch {
      replies.push('操作失败，请检查拉黑列表存储：' + label({ userId, name }, replies.length));
    }
  }
  return replies.join('\n');
}
