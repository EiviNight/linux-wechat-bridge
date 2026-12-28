import * as fs from 'node:fs/promises';

// Only the original driver envelope can establish a target. Never infer one
// from the normalized attachment, quoted media, a local path or a history row.
const native = new Set([43, 62, '43', '62']);
const pending = new Set(['metadata_pending', 'media_metadata_unavailable',
  'media_not_downloaded', 'not_in_local_history']);
const keyOf = (chat, id) => JSON.stringify([chat, id]);
const identifier = s => typeof s === 'string' && /^[^\s\x00-\x1f]{1,256}$/u.test(s);
const enabled = value => value === undefined || value === '1';

function indirect(e) {
  return e.isHistory || e.history || e.fromHistory || e.archiveLocal || e.localPath ||
    e.forward || e.forwarded || e.isForward || e.isForwarded || e.isQuoteOfSelf ||
    e.quote || e.quoted || e.isQuoted || e.quotedAttachment || e.quotedServerId ||
    e.quotedText || e.quotedType || e.quotedSenderId || e.quotedSenderName || e.quotedFilename ||
    e.quotedRevoked || e.quotedUnavailable || e.revoked || e.recalled || e.revokedServerId;
}

function target(e, now) {
  if (!e || !native.has(e.localType)) return;
  const { chatId, senderId, selfId, serverId, messageId, timestamp, isGroup, attachments } = e;
  if (!identifier(chatId) || !identifier(senderId) || !identifier(selfId) ||
      isGroup !== chatId.endsWith('@chatroom') || (!isGroup && senderId !== chatId) ||
      senderId.endsWith('@chatroom') || selfId.endsWith('@chatroom') ||
      chatId === 'filehelper' || e.isFileHelper || senderId === 'system' || senderId === selfId ||
      e.isSelf !== false || e.fromMe || e.pat || e.wcpay || e.eventType || indirect(e) ||
      /(?:<|&lt;)(?:appmsg|refermsg|recorditem|revokemsg)\b|\[合并转发/iu.test(e.text) ||
      !Number.isSafeInteger(timestamp) || timestamp < now - 60_000 || timestamp > now + 5000 ||
      typeof serverId !== 'string' || !/^[1-9]\d{0,19}$/u.test(serverId) || BigInt(serverId) >= 2n ** 64n ||
      (e.svrId != null && e.svrId !== serverId) ||
      (messageId != null && (typeof messageId !== 'string' || messageId.length > 512))) return;
  if (attachments != null) {
    if (!Array.isArray(attachments) || attachments.length > 1) return;
    if (attachments.length) {
      const a = attachments[0];
      if (!a || (a.type !== 'video' && !native.has(a.type)) || a.svrId !== serverId ||
          (a.serverId != null && a.serverId !== serverId) || indirect(a) || a.isSelf || a.fromMe ||
          (a.senderId != null && a.senderId !== senderId) || (a.chatId != null && a.chatId !== chatId) ||
          (a.localId != null && e.localId != null && a.localId !== e.localId)) return;
    }
  }
  return { chatId, senderId, selfId, serverId, messageId, timestamp, isGroup };
}

async function original(file, files) {
  // The driver has already checked the MP4 container. Verify that the
  // regular file has not changed since then, without reading its contents.
  if (file.kind !== 'video' || file.mimeType !== 'video/mp4' || !Number.isSafeInteger(file.size) ||
      file.size < 16 || typeof file.localPath !== 'string' || !file.localPath.startsWith('/') ||
      !/\.mp4$/iu.test(file.localPath)) return false;
  try {
    if (await files.realpath(file.localPath) !== file.localPath) return false;
    const info = await files.stat(file.localPath);
    return info.isFile() && info.size === file.size;
  } catch { return false; }
}

const matches = (r, chat, id) => r?.ok === true && !r.code && !r.error &&
  (r.status == null || Number(r.status) === 200) && (r.chatId == null || r.chatId === chat) &&
  (r.svrId == null || r.svrId === id) && (r.serverId == null || r.serverId === id);
const cover = r =>
  r.kind === 'image' && r.variant === 'video_thumb' &&
  Number.isSafeInteger(r.size) && r.size > 0 && typeof r.localPath === 'string' && !!r.localPath;
const retry = [2000, 3000, 4500, 6000, 8000, 10_000];
const clickInterval = 5500;
const loadBudget = 30_000;

// Timers release worker slots between probes. Only IDs and timestamps survive
// admission. No reply, archive write, upload or model interface is needed.
export function createVideoPreload({ client, allowed, log, env = process.env, files = fs }) {
  const groups = enabled(env.WECHAT_VIDEO_PRELOAD_GROUP);
  const privateChats = enabled(env.WECHAT_VIDEO_PRELOAD_PRIVATE);
  const clicks = enabled(env.WECHAT_VIDEO_ALLOW_CLICK) && enabled(env.WECHAT_AUTO_LOAD_VIDEO);
  const recent = new Map();
  const queue = new Set();
  let closed = false, busy = false, nextClick = 0, running = 0;
  const report = status => log('video preload', 'status=' + status);

  function valid(job) {
    if (!job || closed || job.controller.signal.aborted || Date.now() >= job.until) return false;
    try { return allowed(job.event) === true; } catch { return false; }
  }

  function finish(job, status) {
    if (!queue.delete(job)) return;
    clearTimeout(job.timer);
    report(status);
  }

  function expire(job, status) {
    clearTimeout(job.expiry);
    if (recent.get(job.key) === job) recent.delete(job.key);
    job.controller.abort();
    finish(job, status);
  }

  function cancel(chatId, serverId, senderId) {
    for (const job of recent.values()) {
      const e = job.event;
      if ((!chatId || e.chatId === chatId) && (!serverId || e.serverId === String(serverId)) &&
          (!senderId || e.senderId === senderId)) expire(job, 'cancelled');
    }
  }

  // Both paths require a fresh, independently observed native message, even
  // when a user explicitly asks about a quote. No retry of an uncertain click.
  function canRequest(chatId, svrId, file) {
    const job = recent.get(keyOf(chatId, svrId));
    return clicks && !busy && matches(file, chatId, svrId) && cover(file) && file.canLoadVideo === true &&
      valid(job) && !job.attempted && !job.ready && !job.checking && Date.now() >= job.after &&
      Date.now() >= nextClick && job.until - Date.now() >= loadBudget;
  }

  async function request({ chatId, svrId, signal }, file) {
    if (signal.aborted || !canRequest(chatId, svrId, file)) return;
    const job = recent.get(keyOf(chatId, svrId));
    job.attempted = busy = true;
    nextClick = Date.now() + clickInterval;
    try {
      const ticket = AbortSignal.any([signal, job.controller.signal]);
      const result = await client.loadVideo({ chatId, svrId, signal: ticket });
      if (ticket.aborted) return;
      report(result?.ok === true && result.ready === true ? 'load_returned' : 'load_unavailable');
    } finally { busy = false; }
  }

  function schedule(job, delay) {
    job.timer = setTimeout(() => {
      job.due = true;
      pump();
    }, delay);
    job.timer.unref();
  }

  function pump() {
    for (const job of queue) {
      if (running >= 3) break;
      if (!job.due) continue;
      job.due = false;
      running++;
      probe(job).catch(() => expire(job, 'failed')).finally(() => { running--; pump(); });
    }
  }

  async function probe(job) {
    if (!valid(job)) return expire(job, 'cancelled');
    const { chatId, serverId: svrId } = job.event;
    const { signal } = job.controller;
    let file;
    try {
      file = await client.resolveMedia({ chatId, svrId, kind: 'video', signal });
    } catch (error) { file = { ok: false, status: error?.status, code: error?.code }; }
    if (signal.aborted) return;
    if (!valid(job)) return expire(job, 'cancelled');
    if ([401, 403].includes(Number(file?.status))) return expire(job, 'denied');
    if (file?.ok === true && !matches(file, chatId, svrId)) return expire(job, 'failed');
    if (file?.ok === true && file.variant === 'video') {
      job.checking = true;
      const ready = await original(file, files);
      job.checking = false;
      if (!valid(job)) return expire(job, 'cancelled');
      if (ready) {
        job.ready = true;
        return finish(job, 'original');
      }
    } else if (file?.ok === true && cover(file)) {
      if (!job.cover) report('cover');
      job.cover = true;
      if (canRequest(chatId, svrId, file)) {
        try { await request({ chatId, svrId, signal }, file); }
        catch (error) {
          if ([401, 403].includes(Number(error?.status))) return expire(job, 'denied');
          if (!signal.aborted) report('load_failed');
        }
        // A late first cover still gets a final cache check after the request.
        if (!signal.aborted && job.step === retry.length) return schedule(job, 2000);
      } else if (clicks && !job.attempted && file.canLoadVideo === true &&
                 job.step === retry.length && (busy || Date.now() < nextClick)) {
        // A burst can exhaust the cache retries while another target owns the
        // desktop. Re-resolve after the cooldown, never queue a stale click.
        if (Date.now() + clickInterval + loadBudget <= job.until) return schedule(job, clickInterval);
      }
    } else if (file?.ok !== false || !pending.has(file.code)) {
      return expire(job, 'failed');
    }
    if (signal.aborted) return;
    if (job.step >= retry.length) return finish(job, job.cover ? 'cover_only' : 'timeout');
    schedule(job, retry[job.step++]);
  }

  function offer(raw) {
    if (closed) return;
    const now = Date.now();
    const event = target(raw, now);
    if (!event) return;
    const key = keyOf(event.chatId, event.serverId);
    if (recent.has(key)) return;
    const auto = event.isGroup ? groups : privateChats;
    if (!auto && !clicks) return;
    if (recent.size >= 1024 || (auto && queue.size >= 32)) return report('full');
    const until = Math.min(now + 90_000, event.timestamp + 120_000);
    const job = { event, key, until, after: now + 3000, controller: new AbortController(), step: 0 };
    if (!valid(job)) return;
    recent.set(key, job);
    job.expiry = setTimeout(() => expire(job, 'timeout'), until - now);
    job.expiry.unref();
    if (auto) {
      queue.add(job);
      schedule(job, 1500);
      report('queued');
    }
  }

  return { offer, canRequest, request, cancel, close() { closed = true; cancel(); } };
}
