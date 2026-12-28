const norm = s => typeof s === 'string'
  ? s.normalize('NFKC').replace(/\r\n?|\u2028|\u2029/g, '\n').trim()
  : '';

const size = s => Array.from(s).length;

const han = /\p{Unified_Ideograph}+/gu;

const clause =
  /^([\p{Unified_Ideograph}A-Za-z0-9]{2,6})(?=[,!?、:。~\s]|$)/u;

const prefix = /^\p{Unified_Ideograph}{2}/u;

const cadence =
  /^([\p{Unified_Ideograph}A-Za-z0-9]{2,4})[,!]\s*(.+)$/su;

// Structural expressions only. Never add slang or evaluative phrases.
const grammar =
  /为什么|这个|那个|不过|但是|如果|因为|所以|虽然|而且|或者|还是|其实|就是|不是|没有|可以|怎么|什么|的是|一下|一个|这么|那么|不会|不能|已经|应该|的话|时候/gu;

// Mask whole persona expressions before extracting substrings.
// 小鱼干 is counted separately with a higher threshold.
const persona = /助手|猫猫|本喵|助手|小鱼干/gu;

const listItem =
  /^\s*(?:[-*+•]\s+|\d+[.)、]|[一二三四五六七八九十]+、)/mu;

/**
 * Return normalized casual self-chat text, or an empty string.
 */
function casual(m) {
  if (m?.isSelf !== true && !(m?.isSelf == null && m?.role === 'assistant')) return '';

  const s = norm(m.text ?? m.content);

  if (s.length > 320) return '';

  const length = size(s);
  // A standalone interjection plus punctuation is a complete chat bubble.
  if (length > 160 || (length < 3 && !/^\p{Unified_Ideograph}[!?~。—]$/u.test(s))) return '';

  if (
    s.split('\n').length >= 4 ||
    (s.includes('\n') && listItem.test(s))
  ) {
    return '';
  }

  if (
    /^(?:\/|\[(?:表情包|已执行|ATTACH_|CTRL:|SKIP|图片|语音|视频|文件))/imu.test(s) ||
    /\x60{3}|^~~~\s*\w*\n|[\x00-\x08\x0b-\x1f\x7f]/u.test(s)
  ) {
    return '';
  }

  if (/^[\[{]/u.test(s)) {
    try {
      JSON.parse(s);
      return '';
    } catch {
      // Ordinary bracketed chat.
    }
  }

  return s;
}

/**
 * Input history must be ordered oldest to newest.
 */
function detectStyle({
  recentMessages,
  currentBatchTexts = [],
  currentSpeakerNames = [],
  maxSelfMessages = 10,
} = {}) {
  if (!Array.isArray(recentMessages)) return;

  const limit = Number.isInteger(maxSelfMessages)
    ? maxSelfMessages
    : 10;

  // Filter first, then take the newest eligible self bubbles.
  // Internally rows[0] is the newest eligible bubble.
  const rows = [];

  for (
    let i = recentMessages.length - 1;
    i >= 0 && rows.length < limit;
    i--
  ) {
    const s = casual(recentMessages[i]);
    if (s) rows.push(s);
  }

  if (rows.length < 2) return;

  // Build a topic index once per turn so current topics and speaker names are exempt.
  const topic = new Set();

  for (const text of [...currentBatchTexts, ...currentSpeakerNames]) {
    const a = [...norm(text).toLowerCase()];

    for (let i = 1; i < a.length; i++) {
      topic.add(a[i - 1] + a[i]);
    }
  }

  function relevant(word) {
    const chars = [...word.toLowerCase()];

    return chars.some(
      (c, i) => i > 0 && topic.has(chars[i - 1] + c)
    );
  }

  const starts = new Map();
  const grams = new Map();
  const ends = new Map();
  const shortTails = new Map();

  let beats = 0;

  function hit(map, word, i) {
    const v = map.get(word) ?? {
      word,
      count: 0,
      fresh: 0,
    };

    v.count++;
    if (i < 3) v.fresh++;
    map.set(word, v);
  }

  rows.forEach((s, i) => {
    const clean = s.replace(persona, '|').replace(grammar, '|');

    // Detector 1: complete opening clause and two-Han prefix.
    const full = s.match(clause)?.[1];
    const short = s.match(prefix)?.[0];

    for (const w of new Set([full, short])) {
      if (w && clean.startsWith(w)) {
        hit(starts, w, i);
      }
    }

    // Detector 2: distinct 2-4 character phrases per bubble.
    const seen = new Set();

    if (s.includes('小鱼干')) {
      seen.add('小鱼干');
    }

    for (const run of clean.match(han) ?? []) {
      const a = [...run];

      for (let j = 0; j < a.length; j++) {
        for (let n = 2; n <= 4 && j + n <= a.length; n++) {
          seen.add(a.slice(j, j + n).join(''));
        }
      }
    }

    for (const w of seen) {
      hit(grams, w, i);
    }

    // Detector 3: recent structural cadence (last 5) and endings (last 4).
    if (i < 5) {
      const m = s.match(cadence);

      if (m && size(m[2].trim()) > size(m[1])) {
        beats++;
      }

      if (i < 4) {
        const end = s.match(
          /[!?.。~…呀啊呢啦吧嘛哦哟哇呗了的]$/u
        )?.[0];

        if (end) hit(ends, end, i);

        // Ignore variations in dash length and punctuation. Count at most
        // one short closing sound per bubble, without a catchphrase list.
        const stem = clean.replace(/[\p{P}~\s]+$/u, '');
        const detached = stem.match(/(?:^|[\p{P}~\s])(\p{Unified_Ideograph}{1,2})$/u)?.[1];
        const tail = detached || (stem !== clean && stem.match(/\p{Unified_Ideograph}$/u)?.[0]);
        if (tail && !relevant(tail)) hit(shortTails, tail, i);
      }
    }
  });

  const open = [...starts.values()]
    .filter(v => v.count >= 2 && !relevant(v.word))
    .sort((a, b) =>
      (b.count + b.fresh) - (a.count + a.fresh) ||
      size(b.word) - size(a.word)
    )[0]?.word;

  const phrases = [...grams.values()]
    .filter(v =>
      v.count >= (v.word === '小鱼干' ? 4 : 3) &&
      !relevant(v.word)
    )
    .sort((a, b) =>
      size(b.word) - size(a.word) ||
      b.count - a.count ||
      b.fresh - a.fresh
    );

  const longer = open && phrases.find(
    v => v.word.includes(open) && v.word !== open
  );

  const word = longer?.word || open || phrases[0]?.word;

  const ending = [...shortTails.values()].some(v => v.count >= 3) ||
    (rows.length >= 4 && [...ends.values()].some(v => v.count >= 3));
  return { word, opening: Boolean(word && word === open), rhythm: beats >= 3 && rows.length >= 5, ending };
}

function formatStyleHint(patterns, isGroup = true) {
  if (!patterns) return '';
  const { word, opening, rhythm, ending } = patterns;
  const notes = [];

  if (word && /\d/u.test(word)) {
    notes.push(opening ? '起手重复' : '措辞重复');
  } else if (word && /^[\p{Unified_Ideograph}A-Za-z]{2,6}$/u.test(word)) {
    notes.push(
      opening
        ? '刚连着用「' + word + '」起手'
        : '最近连着提了好几次「' + word + '」'
    );
  }

  if (rhythm) {
    notes.push('老是「短起手+长点评」同一种节奏');
  }

  if (ending) {
    notes.push('几句收尾太雷同');
  }

  if (!notes.length) return '';

  const tail = isGroup
    ? '这句别套惯性，直接顺着眼前的梗接话、反问或给个短反应，开头和语气换一种。'
    : '这句别套惯性，顺着对方的话自然换种起手、长短和收尾。';

  return `[表达换换花样：${notes.join('，')}。${tail}]`;
}

export function buildStyleVarietyHint(options = {}) {
  return formatStyleHint(detectStyle(options), options.isGroup);
}

/**
 * Shared archive-first adapter.
 * Supports synchronous and asynchronous archive implementations.
 * Style detection must never prevent a normal reply.
 */
async function readPatterns({
  archive,
  sessionKey,
  fallback,
  ...options
}) {
  let rows;

  try {
    rows = await archive?.getRecent(sessionKey, 60);
  } catch {
    // Use in-memory history.
  }

  try {
    if (!Array.isArray(rows) || !rows.length) {
      rows = await fallback?.();
    }

    if (!Array.isArray(rows)) return;
    const recentMessages = rows.filter(m => !sessionKey || !m?.sessionKey || m.sessionKey === sessionKey);
    return detectStyle({ ...options, recentMessages });
  } catch {
    return undefined;
  }
}

export async function readStyleHint(options) {
  return formatStyleHint(await readPatterns(options), options.isGroup);
}

// The relay never receives a quoted example, name, identifier or archive row.
export async function readStyleFlags(options) {
  const patterns = await readPatterns(options);
  if (!patterns) return;
  const { word, opening, rhythm, ending } = patterns;
  return { opening, phrase: Boolean(word && !opening), rhythm, ending };
}
