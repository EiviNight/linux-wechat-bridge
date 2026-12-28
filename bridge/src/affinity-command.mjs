const unavailable = '好感度查询暂时不可用，请稍后再试。';

function field(value, max) {
  const text = String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
    .trim()
    .replaceAll('[', '［')
    .replaceAll(']', '］');

  if (text.length <= max) return text;

  return text.slice(0, max - 1)
    .replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export async function affinityReply({
  authorized,
  isPrivate,
  argument,
  runAffinityCli,
}) {
  if (authorized !== true) {
    return '只有管理员可以查询好感度。';
  }

  if (isPrivate !== true) {
    return '为避免在群里泄露具体好感度数值，请私聊我使用 /好感度 查询。';
  }

  let q = String(argument ?? '').trim();

  const scope = /^(qq|wx|微信|all)(?=\s|$)/i.exec(q);

  const platform = scope
    ? scope[1].toLowerCase().replace('微信', 'wx')
    : 'all';

  if (scope) {
    q = q.slice(scope[0].length).trimStart();
  }

  let page = 1;

  const opt = scope && /^--page=(\d+)(?=\s|$)/.exec(q);

  if (opt) {
    page = Number(opt[1]);

    if (page < 1 || page > 1000000) {
      return '页码应为 1 到 1000000 。';
    }

    q = q.slice(opt[0].length).trimStart();
  }

  if (q.length > 256 || q.includes('\0')) {
    return '请缩短或检查查询词。';
  }

  try {
    const raw = await runAffinityCli([
      'query',
      '--platform=' + platform,
      '--page=' + page,
      '--search=' + q,
    ]);

    const data = JSON.parse(raw);

    if (
      data.ok !== true ||
      !Array.isArray(data.rows) ||
      data.rows.length > 20
    ) {
      return unavailable;
    }

    if (!data.rows.length) {
      if (page > 1) {
        return '这页没有更多记录。';
      }

      if (data.owner === true) {
        return '管理员不参与好感度排名。';
      }

      return q
        ? '没查到匹配的好感度记录。'
        : '暂无好感度记录。';
    }

    const lines = data.rows.map((r, i) => {
      if (
        !['qq', 'wx'].includes(r.platform) ||
        !Number.isSafeInteger(r.score) ||
        typeof r.user_id !== 'string' ||
        typeof r.chat !== 'string'
      ) {
        throw new Error('Invalid affinity row');
      }

      const app = r.platform === 'qq' ? 'QQ' : '微信';
      const chat = r.chat ? '群 ' + field(r.chat, 24) : '私聊';
      const name = field(r.display_name, 18) || '未命名';
      const rank = (page - 1) * 20 + i + 1;

      return `${rank}. ${app}${chat} ${name} (${field(r.user_id, 28)}) ${r.score}`;
    });

    lines.unshift(`好感度 · ${platform} · 第 ${page} 页`);

    if (data.more === true) {
      lines.push(
        `下一页 /好感度 ${platform} --page=${page + 1}` +
        (q ? ' 后接原搜索词' : ''),
      );
    }

    return lines.join('\n');
  } catch {
    return unavailable;
  }
}

export async function selfAffinity({ platform, senderId, chat, nickname, runAffinityCli, isOwner = false }) {
  const uid = String(senderId);
  if (isOwner) return '管理员不参与好感度排名。';
  const name = String(nickname || '').replace(/wxid_[\w-]+|\d{5,}|[\r\n\[\]]/gi, '').trim().slice(0, 40);
  const display = !name || name === uid ? '这位群友' : name;
  try {
    let score = 0;
    for (let page = 1; ; page++) {
      const args = ['query', '--platform=' + platform, '--search=' + uid];
      if (page > 1) args.push('--page=' + page);
      const data = JSON.parse(await runAffinityCli(args));
      if (!data.ok || !Array.isArray(data.rows)) throw new Error();
      const row = data.rows.find(r => r.platform === platform && r.user_id === uid && r.chat === String(chat));
      if (row) {
        if (!Number.isInteger(row.score)) throw new Error();
        score = Math.min(30, Math.max(-20, row.score));
        break;
      }
      if (!data.more || !data.rows.length) break;
      if (page >= 100) throw new Error();
    }
    const level = score <= -10 ? '较低'
      : score < 0 ? '偏低'
      : score < 5 ? '初识'
      : score < 12 ? '熟悉'
      : score < 20 ? '好友'
      : '亲密';
    return display + '，' + score + ' 分 · ' + level + '。';
  } catch {
    return unavailable;
  }
}
