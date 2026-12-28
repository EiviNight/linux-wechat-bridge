import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const MAX_RECENT_SESSIONS = 256;

export const validId = value => {
  const id = String(value ?? '').trim();
  return id === '0' ? '' : id;
};
const sourceId = item => validId(item.serverId) || validId(item.svrId);
export const quoteId = item => validId(item.quotedServerId) || validId(item.quotedAttachment?.svrId);
const normalized = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
function digest(value) {
  const text = normalized(value);
  return text && createHash('sha256').update(text).digest('hex');
}

// Keep only fingerprints for late quotes, never the revoked body or display name.
export function quoteFingerprint(item, quoted = false) {
  return {
    id: quoted ? quoteId(item) : sourceId(item),
    uid: validId(quoted ? item.quotedSenderId : item.senderId || item.userId),
    name: digest(quoted ? item.quotedSenderName : item.senderName || item.nickname),
    body: digest(quoted ? item.quotedText : item.text),
  };
}

export function matchesRevokedQuote(quote, target) {
  if (quote.id && target.id) return quote.id === target.id;
  const sameAuthor = quote.uid && target.uid ? quote.uid === target.uid
    : quote.name && target.name ? quote.name === target.name : undefined;
  if (sameAuthor === false) return false;
  if (quote.body && target.body) return quote.body === target.body;
  return sameAuthor === true;
}

export function clearQuote(item) {
  const clean = { ...item, quotedText: '', quotedSenderName: '', quotedAttachment: null, isQuoteOfSelf: false };
  for (const field of ['quotedServerId', 'quotedSenderId', 'quotedFilename', 'quotedType', 'quotedIsAdmin']) delete clean[field];
  return clean;
}

export class WeChatClient {
  constructor({ sendEnabled = false, transferEnabled = false, quiet, driverUrl, token, recentMessagesLimit = 80, fetchImpl = fetch, signal }) {
    const url = new URL(driverUrl);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('driverUrl must use HTTP or HTTPS');
    if (typeof token !== 'string' || !token.trim()) throw new Error('A non-empty driver token is required');
    if (!Number.isSafeInteger(recentMessagesLimit) || recentMessagesLimit < 1) throw new Error('recentMessagesLimit must be a positive integer');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.driverUrl = url.href.replace(/\/+$/u, '');
    this.token = token;
    this.recentMessagesLimit = recentMessagesLimit;
    this.sendEnabled = sendEnabled === true;
    this.transferEnabled = this.sendEnabled && transferEnabled === true;
    this.quiet = quiet;
    this.fetchImpl = fetchImpl;
    this.signal = signal;
    this.recent = new Map();
  }

  async request(path, body, retried = false, taskSignal) {
    if (retried && typeof retried === 'object') {
      taskSignal = retried instanceof AbortSignal ? retried : retried.signal;
      retried = false;
    }
    if (path === '/claim_transfer' && !this.transferEnabled) throw new Error('Transfer claims disabled');
    if (!this.sendEnabled && ['/send', '/config', '/media/load-video'].includes(path)) {
      throw new Error('Driver actions disabled');
    }
    const ticket = ['/send', '/claim_transfer', '/config'].includes(path) && this.quiet?.signal;
    if (ticket) {
      await this.quiet.guard();
      ticket.throwIfAborted();
    }
    const timeoutSignal = AbortSignal.timeout(45000);
    const signal = AbortSignal.any([this.signal, taskSignal, timeoutSignal].filter(Boolean));
    signal.throwIfAborted();
    const response = await this.fetchImpl(`${this.driverUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal
    });
    const raw = response.status === 204 ? '' : await response.text();
    signal.throwIfAborted();
    let result = null;
    if (raw.trim()) {
      try { result = JSON.parse(raw); }
      catch {
        if (response.ok) throw new Error(`WeChat driver ${path} returned invalid JSON`);
      }
    }
    const sending = path === '/send';
    if (response.ok && (!sending || result?.ok === true)) return result;
    const detail = String(result?.error ?? raw).trim().slice(0, 300);
    const rateLimited = sending && (response.status === 429 ||
      ((response.status === 400 || (response.ok && result?.ok === false)) &&
       (result?.code === 'rate_limited' || /^Rate limit(?:\s*:|$)/i.test(detail))));
    const busy = sending && response.status === 503 && result?.code === 'sender_busy';
    const maxRetryAfterSec = 15;
    const hint = result?.retryAfterSec ?? response.headers?.get?.('retry-after');
    let retryAfterSec = hint == null ? 1 : NaN;
    if (typeof hint === 'number') {
      retryAfterSec = hint;
    } else if (typeof hint === 'string') {
      const value = hint.trim();
      if (/^\d+(?:\.\d+)?$/.test(value)) {
        retryAfterSec = Number(value);
      } else if (/^[A-Za-z]{3,9}(?:,|\s)/.test(value) && /\d{2}:\d{2}:\d{2}/.test(value)) {
        const retryAt = Date.parse(value);
        if (Number.isFinite(retryAt)) {
          retryAfterSec = Math.min(maxRetryAfterSec, Math.max(0, (retryAt - Date.now()) / 1000));
        }
      }
    }
    // The bridge owns the entire media retry budget, including rate limits.
    if ((rateLimited || busy) && !retried && !body?.imagePath && !body?.filePath && !body?.asSticker &&
        Number.isFinite(retryAfterSec) && retryAfterSec >= 0 && retryAfterSec <= maxRetryAfterSec) {
      const waitMs = Math.max(100, Math.ceil(retryAfterSec * 1000));
      console.warn(`[wechat-bridge] driver ${result?.code || 'rate_limited'} retry once in ${waitMs}ms`);
      await sleep(waitMs, undefined, { signal });
      signal.throwIfAborted();
      if (ticket) ticket.throwIfAborted();
      return this.request(path, body, true, taskSignal);
    }
    const verb = response.ok ? 'rejected' : 'failed';
    const error = new Error(`WeChat driver ${path} ${verb} (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
    Object.assign(error, { status: response.status, code: result?.code, rateLimited, busy,
      retryable: sending && (rateLimited || busy || [503, 504].includes(response.status) ||
        ['send_unconfirmed', 'sender_timeout'].includes(result?.code)),
      retryAfterSec: Number.isFinite(retryAfterSec) ? retryAfterSec : null, retried });
    throw error;
  }

  async getHealth() { return this.request('/health'); }
  async getChats() { return this.request('/chats'); }

  async resolveAvatar({ chatId, userId, targetName, ownerIds, signal }) {
    return this.request('/avatar/resolve', { chatId, userId, targetName, ownerIds }, false, signal);
  }

  async resolveMedia({ chatId, svrId = '', localId = 0, kind = '', filename = '', signal }) {
    return this.request('/media/resolve', { chatId, svrId, localId, kind, filename }, false, signal);
  }

  async loadVideo({ chatId, svrId, signal }) {
    const timeout = AbortSignal.timeout(30000);
    return this.request('/media/load-video', { chatId, svrId }, true,
      signal ? AbortSignal.any([signal, timeout]) : timeout);
  }

  async sendText({ chatId, chatName, isGroup, text, signal }) {
    if (typeof text !== 'string' || !text.trim()) throw new Error('text must be non-empty');
    this.validateChat(chatId, chatName);
    const result = await this.request('/send', { chatId, chatName, isGroup: Boolean(isGroup), text }, false, signal);
    if (result?.ok === false) throw new Error('WeChat driver rejected text delivery');
    return result;
  }

  async sendImage({ chatId, chatName, isGroup, imagePath, asSticker = false, signal }) {
    if (typeof imagePath !== 'string' || !imagePath.trim()) throw new Error('imagePath must be non-empty');
    this.validateChat(chatId, chatName);
    const result = await this.request('/send', {
      chatId, chatName, isGroup: Boolean(isGroup), imagePath,
      ...(asSticker ? { asSticker: true } : {})
    }, false, signal);
    if (result?.ok === false) throw new Error('WeChat driver rejected image delivery');
    return result;
  }

  async sendSticker({ chatId, chatName, isGroup, imagePath, signal }) {
    return this.sendImage({ chatId, chatName, isGroup, imagePath, asSticker: true, signal });
  }

  async sendFile({ chatId, chatName, isGroup, filePath, signal }) {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('filePath must be non-empty');
    this.validateChat(chatId, chatName);
    const result = await this.request('/send', { chatId, chatName, isGroup: Boolean(isGroup), filePath }, false, signal);
    if (result?.ok === false) throw new Error('WeChat driver rejected file delivery');
    return result;
  }

  async setDryRun(dryRun) {
    if (typeof dryRun !== 'boolean') throw new TypeError('dryRun must be a boolean');
    return this.request('/config', { dryRun });
  }

  async claimTransfer({ chatId, chatName, isGroup, transferId, signal }) {
    if (typeof transferId !== 'string' || !transferId.trim()) throw new Error('transferId must be non-empty');
    if (typeof isGroup !== 'boolean') throw new TypeError('isGroup must be a boolean');
    this.validateChat(chatId, chatName);
    return this.request('/claim_transfer', {
      chatId,
      chatName,
      isGroup,
      transferId: transferId.trim(),
    }, false, signal);
  }

  validateChat(chatId, chatName) {
    if (![chatId, chatName].some(value => typeof value === 'string' && value.trim())) throw new Error('chatId or chatName is required');
  }

  #touchRecent(key) {
    const messages = this.recent.get(key);
    if (messages) {
      this.recent.delete(key);
      this.recent.set(key, messages);
    }
    return messages;
  }

  append(message) {
    const messages = this.#touchRecent(message.sessionKey) ?? [];
    if (messages.some(item => item.messageId === message.messageId)) return;
    messages.push(message);
    if (messages.length > this.recentMessagesLimit) messages.splice(0, messages.length - this.recentMessagesLimit);
    this.recent.set(message.sessionKey, messages);
    while (this.recent.size > MAX_RECENT_SESSIONS) this.recent.delete(this.recent.keys().next().value);
  }

  recordIncoming(evt) {
    const isGroup = Boolean(evt.isGroup);
    const chatId = String(evt.chatId ?? evt.senderId ?? '');
    const message = {
      messageId: String(evt.messageId || randomUUID()),
      userId: String(evt.senderId ?? ''),
      selfId: String(evt.selfId ?? ''),
      nickname: String(evt.senderName ?? evt.nickname ?? evt.senderId ?? ''),
      text: String(evt.text ?? ''),
      serverId: sourceId(evt),
      ...(evt.eventType === 'revoke' ? { eventType: 'revoke' } : {}),
      ...(evt.localType === 10000 ? { localType: 10000 } : {}),
      ...(evt.pat && typeof evt.pat === 'object' && !Array.isArray(evt.pat) ? { pat: {
        fromUsername: String(evt.pat.fromUsername ?? ''),
        pattedUsername: String(evt.pat.pattedUsername ?? ''),
        patSuffix: String(evt.pat.patSuffix ?? '').slice(0, 60),
        isPatSelf: evt.pat.isPatSelf === true,
        ...(Number.isInteger(evt.pat.coalescedCount) ? { coalescedCount: evt.pat.coalescedCount } : {}),
        ...(Array.isArray(evt.pat.patters) ? { patters: evt.pat.patters.map(String).filter(Boolean).slice(0, 5) } : {}),
      } } : {}),
      ...(evt.isPatTrigger === true ? { isPatTrigger: true } : {}),
      ...(evt.quotedServerId ? { quotedServerId: String(evt.quotedServerId) } : {}),
      ...(validId(evt.quotedSenderId) ? { quotedSenderId: validId(evt.quotedSenderId) } : {}),
      ...(evt.quotedSenderName ? { quotedSenderName: String(evt.quotedSenderName) } : {}),
      ...(evt.isQuoteOfSelf === true ? { isQuoteOfSelf: true } : {}),
      quotedText: String(evt.quotedText ?? ''),
      quotedAttachment: evt.quotedAttachment ? structuredClone(evt.quotedAttachment) : null,
      attachments: Array.isArray(evt.attachments) ? structuredClone(evt.attachments) : [],
      isGroup,
      groupId: isGroup ? chatId : '',
      sessionKey: `${isGroup ? 'wx_group' : 'wx_private'}:${chatId}`,
      timestamp: evt.timestamp ?? Date.now()
    };
    this.append(message);
    return structuredClone(message);
  }

  recordOutgoing({ sessionKey, chatId, isGroup, selfId, text, messageId, serverId, localId, attachments = [] }) {
    const message = {
      messageId: messageId || validId(serverId) || randomUUID(), localId, isSelf: true, userId: String(selfId ?? ''), selfId: String(selfId ?? ''), nickname: 'self',
      text: String(text ?? ''), serverId: validId(serverId), attachments: structuredClone(attachments), isGroup: Boolean(isGroup), groupId: isGroup ? String(chatId ?? '') : '',
      sessionKey: String(sessionKey ?? `${isGroup ? 'wx_group' : 'wx_private'}:${chatId ?? ''}`), timestamp: Date.now()
    };
    this.append(message);
    return structuredClone(message);
  }

  static revokedTargets(messages, { serverId = '', senderName = '', withinMs = 150000 } = {}) {
    const id = String(serverId ?? '').trim();
    const name = normalized(senderName).normalize('NFKC');
    if (!Array.isArray(messages) || !messages.length) return [];
    if (id && id !== '0') {
      const linked = messages.filter(item => sourceId(item) === id);
      if (linked.length) return linked;
      return messages.filter(item => !sourceId(item) && validId(item.messageId) === id);
    }
    if (!name || !Number.isFinite(withinMs) || withinMs < 0) return [];
    const now = Date.now();
    let latest = null;
    let latestTime = -Infinity;
    for (const item of messages) {
      if (item.eventType === 'revoke' || item.localType === 10000 || item.localType === 10002) continue;
      if (![item.senderName, item.nickname, item.displayName, item.senderNickname]
        .some(value => normalized(value).normalize('NFKC') === name)) continue;
      if (item.timestamp == null || item.timestamp === '') continue;
      let time = Number(item.timestamp);
      if (!Number.isFinite(time)) time = Date.parse(String(item.timestamp));
      if (time >= 1_000_000_000 && time < 10_000_000_000) time *= 1000;
      else if (time > 1e14) time /= 1000;
      if (!Number.isFinite(time) || time > now + 5000 || now - time > withinMs || time < latestTime) continue;
      latest = item;
      latestTime = time;
    }
    return latest ? [latest] : [];
  }

  redactRevoked(sessionKey, { serverId = '', senderName = '', withinMs = 150000, targets } = {}) {
    const key = String(sessionKey);
    const messages = this.#touchRecent(key);
    if (!messages?.length) return 0;
    const sources = targets ?? WeChatClient.revokedTargets(messages, { serverId, senderName, withinMs });
    const fingerprints = sources.map(item => quoteFingerprint(item));
    const ids = new Set([validId(serverId), ...sources.map(sourceId)].filter(Boolean));
    const messageIds = new Set(sources.map(item => item.messageId).filter(Boolean));
    const kept = [];
    for (const item of messages) {
      if (ids.has(sourceId(item)) || messageIds.has(item.messageId) || sources.includes(item)) continue;
      const linked = ids.has(validId(item.quotedServerId)) || ids.has(validId(item.quotedAttachment?.svrId));
      const quote = quoteFingerprint(item, true);
      kept.push(linked || fingerprints.some(target => matchesRevokedQuote(quote, target)) ? clearQuote(item) : item);
    }
    if (kept.length) this.recent.set(key, kept);
    else this.recent.delete(key);
    return messages.length - kept.length;
  }

  clearRecent(sessionKey) {
    this.recent.delete(String(sessionKey));
  }

  getRecent(sessionKey, limit = 20) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('limit must be a nonnegative integer');
    if (limit === 0) return [];
    return structuredClone((this.#touchRecent(String(sessionKey)) ?? []).slice(-limit));
  }
}
