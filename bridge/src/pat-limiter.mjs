// WeChat "pat / tickle" coalescing and anti-spam limiting.
//
// Pats of the bot are buffered per session so bursts merge into one reply
// trigger. Cooldowns, a sliding-window cap and single-flight protection limit
// how often pats can cause an LLM turn. Pats blocked by these limits are only
// recorded as passive context. Pat-triggered turns never get admin rights;
// commands.adminTurn and index.execute enforce that separately.

export const PAT_DEFAULTS = Object.freeze({
  groupCoalesceMs: 6_000,
  privateCoalesceMs: 3_000,
  groupCooldownMs: 90_000,
  privateCooldownMs: 15_000,
  groupWindowCap: 6,
  groupWindowMs: 60 * 60_000,
  maxPatters: 5,
  maxEntries: 256,
  maxBufferedPerKey: 200,
  suffixMaxChars: 60,
  nameMaxChars: 32,
});

const CONTROL_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const BRACKET_RE = /[[\]［］【】〔〕〖〗<>＜＞]/gu;
const DIRECTIVE_RE = /(?:CTRL|NEON_REQ(?:UEST)?|STICKER|ATTACH_(?:IMG|IMAGE|FILE)|SKIP|SYSTEM|ADMIN)\s*[:：]/giu;
const USERNAME_RE = /^[A-Za-z0-9_@.-]{1,128}$/;

/** Neutralise untrusted text (pat suffixes, display names) before it reaches a prompt. */
export function sanitizePatLabel(value, max = PAT_DEFAULTS.suffixMaxChars) {
  let text = String(value ?? '').slice(0, 4096).normalize('NFKC')
    .replace(CONTROL_RE, ' ').replace(BRACKET_RE, '');
  let previous;
  do {
    previous = text;
    text = text.replace(DIRECTIVE_RE, '');
  } while (text !== previous);
  return text.replace(/\s+/gu, ' ').trim().slice(0, Math.max(0, max)).trim();
}

function safeUsername(value) {
  const text = String(value ?? '').trim();
  return USERNAME_RE.test(text) ? text : '';
}

export function isPatEvent(evt) {
  return Boolean(evt && typeof evt === 'object' &&
    (evt.isPatTrigger === true || (evt.pat && typeof evt.pat === 'object')));
}

/** Return a clean copy of the `pat` payload, or null when the value is not a pat object. */
export function normalizePat(pat) {
  if (!pat || typeof pat !== 'object' || Array.isArray(pat)) return null;
  const out = {
    fromUsername: safeUsername(pat.fromUsername),
    pattedUsername: safeUsername(pat.pattedUsername),
    patSuffix: sanitizePatLabel(pat.patSuffix, PAT_DEFAULTS.suffixMaxChars),
    isPatSelf: pat.isPatSelf === true,
  };
  const count = Number(pat.coalescedCount);
  if (Number.isInteger(count) && count > 0) out.coalescedCount = Math.min(count, 10_000);
  if (Array.isArray(pat.patters)) out.patters = pat.patters.map(safeUsername).filter(Boolean).slice(0, PAT_DEFAULTS.maxPatters);
  return out;
}

/** Build the Chinese text the model sees for a merged burst of pats. */
export function buildPatText({ isGroup, names = [], uniqueCount = names.length, count = 1, suffix = '', maxPatters = PAT_DEFAULTS.maxPatters }) {
  const shown = names.slice(0, maxPatters);
  const who = shown.length ? shown.join('、') : (isGroup ? '有群友' : '对方');
  const more = uniqueCount > shown.length ? ` 等${uniqueCount}人` : '';
  const sfx = suffix ? `（附言：${suffix}）` : '';
  if (!isGroup) {
    return count > 1
      ? `[拍一拍: ${who} 连续拍了你 ${count} 下${sfx}]（私聊里对方在逗你，自然、简短地回应一句就好）`
      : `[拍一拍: ${who} 拍了拍你${sfx}]（私聊里对方在逗你，自然、简短地回应一句就好）`;
  }
  if (uniqueCount <= 1) {
    return count > 1
      ? `[拍一拍: ${who} 连续拍了你 ${count} 下${sfx}]（群友在逗你玩，自然、简短地回应一句就好）`
      : `[拍一拍: ${who} 拍了拍你${sfx}]（群友在逗你玩，自然、简短地回应一句就好）`;
  }
  return `[拍一拍: ${who}${more} 一起拍了你，共 ${count} 下${sfx}]（大家在逗你玩，用一句话自然地统一回应，不必逐个回复）`;
}

function positiveInt(value, fallback, max = 2_147_483_647) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

function nonNegativeInt(value, fallback, max = 2_147_483_647) {
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

export function validatePatLimits(overrides = {}) {
  const src = overrides && typeof overrides === 'object' ? overrides : {};
  return {
    groupCoalesceMs: nonNegativeInt(src.groupCoalesceMs, PAT_DEFAULTS.groupCoalesceMs, 60_000),
    privateCoalesceMs: nonNegativeInt(src.privateCoalesceMs, PAT_DEFAULTS.privateCoalesceMs, 60_000),
    groupCooldownMs: nonNegativeInt(src.groupCooldownMs, PAT_DEFAULTS.groupCooldownMs, 86_400_000),
    privateCooldownMs: nonNegativeInt(src.privateCooldownMs, PAT_DEFAULTS.privateCooldownMs, 86_400_000),
    groupWindowCap: positiveInt(src.groupWindowCap, PAT_DEFAULTS.groupWindowCap, 1000),
    groupWindowMs: positiveInt(src.groupWindowMs, PAT_DEFAULTS.groupWindowMs, 86_400_000),
    maxPatters: positiveInt(src.maxPatters, PAT_DEFAULTS.maxPatters, 20),
    maxEntries: positiveInt(src.maxEntries, PAT_DEFAULTS.maxEntries, 10_000),
    maxBufferedPerKey: positiveInt(src.maxBufferedPerKey, PAT_DEFAULTS.maxBufferedPerKey, 10_000),
    suffixMaxChars: positiveInt(src.suffixMaxChars, PAT_DEFAULTS.suffixMaxChars, 200),
    nameMaxChars: positiveInt(src.nameMaxChars, PAT_DEFAULTS.nameMaxChars, 100),
  };
}

/** Strict minimal whitelisted projection for every pat event (passive or triggered). */
export function projectPatEvent(evt, pat, limits = PAT_DEFAULTS) {
  const cleanPat = normalizePat(pat) || {
    fromUsername: '', pattedUsername: '', patSuffix: '', isPatSelf: false,
  };
  const cleanName = sanitizePatLabel(evt?.senderName || cleanPat.fromUsername, limits.nameMaxChars) ||
    (evt?.isGroup ? '群友' : '对方');
  const sfx = cleanPat.patSuffix ? `（${cleanPat.patSuffix}）` : '';
  const whom = cleanPat.isPatSelf ? '你' : (cleanPat.pattedUsername === cleanPat.fromUsername ? '自己' : '某人');
  const passiveText = `[拍一拍: ${cleanName} 拍了拍${whom}${sfx}]`;
  return {
    messageId: String(evt?.messageId || ''),
    chatId: String(evt?.chatId || ''),
    chatName: String(evt?.chatName || ''),
    isGroup: Boolean(evt?.isGroup),
    isFileHelper: Boolean(evt?.isFileHelper),
    senderId: String(evt?.senderId || cleanPat.fromUsername || ''),
    senderName: cleanName,
    selfId: String(evt?.selfId || ''),
    isSelf: Boolean(evt?.isSelf),
    serverId: String(evt?.serverId || ''),
    localType: Number.isFinite(Number(evt?.localType)) ? Number(evt.localType) : 0,
    timestamp: evt?.timestamp ?? Date.now(),
    text: passiveText,
    isAtSelf: false,
    isQuoteOfSelf: false,
    quotedText: '',
    quotedServerId: '',
    quotedSenderId: '',
    quotedSenderName: '',
    quotedType: 0,
    quotedAttachment: null,
    attachments: [],
    pat: cleanPat,
  };
}

/** Merge buffered pat events into a single trigger event using strict minimal projection. */
export function buildCoalescedPatEvent(events, limits = PAT_DEFAULTS, meta = null) {
  const last = events[events.length - 1];
  const ids = meta?.uniqueIds ? [...meta.uniqueIds] : [];
  const names = meta?.uniqueNames ? [...meta.uniqueNames] : [];
  if (!meta) {
    for (const item of events) {
      const id = String(item.pat?.fromUsername || item.senderId || '');
      if (!id || ids.includes(id)) continue;
      ids.push(id);
      names.push(sanitizePatLabel(item.senderName || id, limits.nameMaxChars) || '群友');
    }
  }
  let suffix = meta?.latestSuffix || '';
  if (!suffix) {
    for (let i = events.length - 1; i >= 0 && !suffix; i -= 1) {
      suffix = sanitizePatLabel(events[i].pat?.patSuffix, limits.suffixMaxChars);
    }
  }
  const totalCount = meta?.totalCount ?? events.length;
  const projected = projectPatEvent(last, last.pat, limits);
  return {
    ...projected,
    messageId: `pat:${String(projected.messageId || '')}:${totalCount}`,
    text: buildPatText({
      isGroup: projected.isGroup,
      names,
      uniqueCount: ids.length,
      count: totalCount,
      suffix,
      maxPatters: limits.maxPatters,
    }),
    isPatTrigger: true,
    pat: {
      fromUsername: projected.pat.fromUsername,
      pattedUsername: projected.pat.pattedUsername,
      patSuffix: suffix,
      isPatSelf: true,
      coalescedCount: totalCount,
      patters: ids.slice(0, limits.maxPatters),
    },
  };
}

function setBounded(map, key, value, max) {
  const cap = positiveInt(max, PAT_DEFAULTS.maxEntries, 10_000);
  map.delete(key);
  map.set(key, value);
  while (map.size && map.size > cap) map.delete(map.keys().next().value);
}

export function createPatCoalescer({
  onTrigger,
  onPassive = () => {},
  isAllowed = () => true,
  signal,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
  limits: overrides = {},
} = {}) {
  const limits = validatePatLimits(overrides);
  const buffers = new Map();
  const lastTriggerAt = new Map();
  const windows = new Map();
  const inFlight = new Set();
  let closed = false;

  const passive = (evt, reason) => {
    try { onPassive(evt, reason); }
    catch (error) { log('pat passive record failed', error); }
    return { status: 'passive', reason };
  };

  function pruneExpired(t) {
    const maxCooldown = Math.max(limits.groupCooldownMs, limits.privateCooldownMs);
    for (const [k, at] of lastTriggerAt) {
      if (t - at >= maxCooldown) lastTriggerAt.delete(k);
    }
    for (const [k, list] of windows) {
      const kept = list.filter(at => t - at < limits.groupWindowMs);
      if (kept.length) windows.set(k, kept);
      else windows.delete(k);
    }
  }

  function recentWindow(key, t) {
    const list = (windows.get(key) || []).filter(at => t - at < limits.groupWindowMs);
    if (list.length) windows.set(key, list);
    else windows.delete(key);
    return list;
  }

  function blockReason(key, isGroup, t) {
    if (inFlight.has(key)) return 'in_flight';
    const last = lastTriggerAt.get(key);
    const cooldown = isGroup ? limits.groupCooldownMs : limits.privateCooldownMs;
    if (last !== undefined && t - last < cooldown) return 'cooldown';
    if (isGroup && recentWindow(key, t).length >= limits.groupWindowCap) return 'window_cap';
    return '';
  }

  function fire(key, buffer) {
    if (buffers.get(key) !== buffer) return undefined;
    buffers.delete(key);
    if (closed || signal?.aborted) return undefined;
    const events = buffer.events.filter(evt => isAllowed(evt));
    if (!events.length) return undefined;
    // Recheck every participant, including overflow actors represented only
    // in metadata. Rebuild from retained events if permissions changed.
    const last = events.at(-1);
    const useMeta = events.length === buffer.events.length &&
      (buffer.totalCount === events.length || [...buffer.uniqueIds].every(id =>
        isAllowed({ ...last, senderId: id, pat: { ...last.pat, fromUsername: id } })));
    const t = now();
    pruneExpired(t);
    const reason = blockReason(key, buffer.isGroup, t);
    if (reason) {
      for (const evt of events) passive(evt, reason);
      return undefined;
    }
    if (!lastTriggerAt.has(key) && lastTriggerAt.size >= limits.maxEntries) {
      for (const evt of events) passive(evt, 'capacity');
      return undefined;
    }
    if (buffer.isGroup && !windows.has(key) && windows.size >= limits.maxEntries) {
      for (const evt of events) passive(evt, 'capacity');
      return undefined;
    }
    setBounded(lastTriggerAt, key, t, limits.maxEntries);
    if (buffer.isGroup) setBounded(windows, key, [...recentWindow(key, t), t], limits.maxEntries);
    const merged = buildCoalescedPatEvent(events, limits, useMeta ? buffer : null);
    inFlight.add(key);
    let result;
    try {
      result = onTrigger(merged, key, events);
    } catch (error) {
      inFlight.delete(key);
      log('pat trigger failed', error);
      return undefined;
    }
    const done = Promise.resolve(result)
      .catch(error => log('pat trigger failed', error))
      .finally(() => inFlight.delete(key));
    return done;
  }

  function trackBufferMeta(buffer, evt) {
    buffer.totalCount += 1;
    const id = String(evt.pat?.fromUsername || evt.senderId || '');
    if (id && !buffer.uniqueIds.has(id)) {
      buffer.uniqueIds.add(id);
      if (buffer.uniqueNames.length < limits.maxPatters) {
        buffer.uniqueNames.push(sanitizePatLabel(evt.senderName || id, limits.nameMaxChars) || '群友');
      }
    }
    const sfx = sanitizePatLabel(evt.pat?.patSuffix, limits.suffixMaxChars);
    if (sfx) buffer.latestSuffix = sfx;
  }

  function offer(evt, key) {
    if (closed || signal?.aborted) return { status: 'closed' };
    if (!evt || evt.isSelf) return { status: 'ignored', reason: 'self' };
    if (!evt.pat?.isPatSelf) return passive(evt, 'not_self_target');
    const cleanEvt = projectPatEvent(evt, evt.pat, limits);
    const buffer = buffers.get(key);
    if (buffer) {
      trackBufferMeta(buffer, cleanEvt);
      if (buffer.events.length >= limits.maxBufferedPerKey) return passive(cleanEvt, 'buffer_full');
      buffer.events.push(cleanEvt);
      return { status: 'coalesced', size: buffer.totalCount };
    }
    const isGroup = Boolean(cleanEvt.isGroup);
    const t = now();
    pruneExpired(t);
    const reason = blockReason(key, isGroup, t);
    if (reason) return passive(cleanEvt, reason);
    if (buffers.size >= limits.maxEntries) return passive(cleanEvt, 'capacity');
    const created = {
      events: [cleanEvt],
      isGroup,
      timer: null,
      totalCount: 0,
      uniqueIds: new Set(),
      uniqueNames: [],
      latestSuffix: '',
    };
    trackBufferMeta(created, cleanEvt);
    created.timer = setTimer(() => { void fire(key, created); },
      isGroup ? limits.groupCoalesceMs : limits.privateCoalesceMs);
    created.timer?.unref?.();
    buffers.set(key, created);
    return { status: 'buffered' };
  }

  function discardPending() {
    for (const buffer of buffers.values()) clearTimer(buffer.timer);
    buffers.clear();
  }

  function close() {
    if (closed) return;
    closed = true;
    discardPending();
    inFlight.clear();
    lastTriggerAt.clear();
    windows.clear();
  }

  if (signal) {
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  }

  return {
    offer,
    discardPending,
    close,
    get closed() { return closed; },
    stats: () => ({ buffered: buffers.size, inFlight: inFlight.size, cooldowns: lastTriggerAt.size, windows: windows.size }),
    isInFlight: key => inFlight.has(key),
  };
}
