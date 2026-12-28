import path from 'node:path';
import fs from 'node:fs';
import { openSafeMediaResponse } from './media-response.mjs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { isStickerAttachment, resolveStickerDescription } from './stickers.mjs';
import { buildSshBaseArgs, sessionDirSlug } from './ssh.mjs';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const GROUP_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const GROUP_MAX_FILE_BYTES = 50 * 1024 * 1024;
const APPROVED_MAX_FILE_BYTES = 200 * 1024 * 1024;
const GROUP_BLOCKED_FILE_EXTS = new Set([
  '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.tgz',
  '.iso', '.img', '.exe', '.dll', '.msi', '.apk', '.dmg', '.bin',
  '.mp4', '.mkv', '.avi', '.mov', '.flv', '.wmv',
]);

export function isBlockedGroupFileExt(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return Boolean(ext && GROUP_BLOCKED_FILE_EXTS.has(ext));
}

export function sanitizeFilename(raw, fallbackExt = '.bin') {
  const base = path.basename(String(raw || 'file')).replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, '_');
  const trimmed = base.replace(/^\.+/, '').slice(0, 80) || 'file';
  if (path.extname(trimmed)) return trimmed;
  return `${trimmed}${fallbackExt}`;
}

function guessExtFromContentType(ct, fallback = '.bin') {
  const lower = String(ct || '').toLowerCase();
  if (lower.includes('image/png')) return '.png';
  if (lower.includes('image/jpeg') || lower.includes('image/jpg')) return '.jpg';
  if (lower.includes('image/webp')) return '.webp';
  if (lower.includes('image/gif')) return '.gif';
  if (lower.includes('application/pdf')) return '.pdf';
  if (lower.includes('text/plain')) return '.txt';
  if (lower.includes('application/json')) return '.json';
  return fallback;
}

function mediaSshArgs(config) {
  return buildSshBaseArgs({
    host: config.agySshHost,
    user: config.agySshUser,
    port: config.agySshPort,
    identityFile: config.agySshKey,
    knownHostsFile: config.agySshKnownHosts,
    multiplex: true,
    connectTimeout: 15,
  });
}

function remoteMediaDir(config, kind, sessionKey) {
  const base = `${config.agyRemoteCwd.replace(/\/+$/, '')}/${kind}`;
  const slug = sessionDirSlug(sessionKey);
  return slug ? `${base}/${slug}` : base;
}

function captureUploadStderr(stream) {
  const data = Buffer.alloc(64 * 1024);
  let used = 0;
  stream.on('data', chunk => {
    if (used < data.length) used += chunk.copy(data, used);
  });
  return () => data.toString('utf8', 0, used).trim();
}

export function uploadBufferToRemoteInbox(config, buffer, safeName, sessionKey = '', { signal } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const uniqueName = `${Date.now()}_${randomBytes(3).toString('hex')}_${sanitizeFilename(safeName)}`;
    const inboxDir = remoteMediaDir(config, 'inbox', sessionKey);
    const remotePath = `${inboxDir}/${uniqueName}`;
    const b64Path = Buffer.from(remotePath, 'utf8').toString('base64');
    const b64Dir = Buffer.from(inboxDir, 'utf8').toString('base64');
    const remoteCmd =
      `DIR="$(printf '%s' '${b64Dir}' | base64 --decode)"; ` +
      `OUT="$(printf '%s' '${b64Path}' | base64 --decode)"; ` +
      `mkdir -p "$DIR" || exit 1; ` +
      `find "$DIR" -maxdepth 1 -type f -mmin +120 -delete 2>/dev/null || true; ` +
      `TMP="$(mktemp -- "$DIR/.upload.XXXXXXXX.tmp")" || exit 1; ` +
      `trap 'rm -f -- "$TMP"' EXIT; ` +
      `trap 'exit 1' HUP INT TERM; ` +
      `cat > "$TMP" && [ "$(wc -c < "$TMP")" -eq ${Buffer.byteLength(buffer)} ] && mv -fT -- "$TMP" "$OUT"`;
    const child = spawn('ssh', [...mediaSshArgs(config), remoteCmd], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      signal, killSignal: 'SIGKILL',
    });
    const readStderr = captureUploadStderr(child.stderr);
    let settled = false;
    const doneReject = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      reject(err);
    };
    const timer = setTimeout(() => doneReject(new Error('SSH inbox upload timed out')), 120_000);
    child.stdin.on('error', doneReject);
    child.on('error', doneReject);
    child.on('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        return reject(new Error(`SSH inbox upload failed (${code}): ${readStderr()}`));
      }
      resolve({ remotePath, uniqueName, size: buffer.length });
    });
    child.stdin.end(buffer);
  });
}

export function downloadBufferFromRemoteOutbox(config, rawFilename, maxBytes = MAX_FILE_BYTES, sessionKey = '') {
  return new Promise((resolve, reject) => {
    const clean = path.basename(String(rawFilename || ''));
    if (!clean || clean !== rawFilename || clean.startsWith('.') || clean.includes('/') || clean.includes('\\')) {
      return reject(new Error(`Unsafe outbox filename: ${rawFilename}`));
    }
    const outboxDir = remoteMediaDir(config, 'outbox', sessionKey);
    const outboxRoot = remoteMediaDir(config, 'outbox', '');
    const hasSession = Boolean(String(sessionKey || '').trim());
    const pyRead = [
      'import os, stat, sys',
      `d = os.path.normpath(${JSON.stringify(outboxDir)})`,
      `root = os.path.normpath(${JSON.stringify(outboxRoot)})`,
      `name = ${JSON.stringify(clean)}`,
      `has_session = ${hasSession ? 'True' : 'False'}`,
      'if not name or name.startswith(".") or os.path.basename(name) != name or chr(92) in name: raise SystemExit(1)',
      'flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK',
      'dirflags = flags | os.O_DIRECTORY',
      'if has_session and (d == root or os.path.dirname(d) != root): raise SystemExit(1)',
      'def open_requested(rootfd):',
      '  if not has_session:',
      '    return os.open(name, flags, dir_fd=rootfd)',
      '  dfd = os.open(os.path.basename(d), dirflags, dir_fd=rootfd)',
      '  try:',
      '    return os.open(name, flags, dir_fd=dfd)',
      '  finally:',
      '    os.close(dfd)',
      'rootfd = os.open(root, dirflags)',
      'try:',
      '  fd = open_requested(rootfd)',
      '  try:',
      '    st = os.fstat(fd)',
      '    if not stat.S_ISREG(st.st_mode): raise SystemExit(2)',
      '    if st.st_nlink != 1: raise SystemExit(3)',
      '    with os.fdopen(fd, "rb", closefd=False) as fp:',
      '      while True:',
      '        chunk = fp.read(65536)',
      '        if not chunk: break',
      '        sys.stdout.buffer.write(chunk)',
      '  finally:',
      '    os.close(fd)',
      'finally:',
      '  os.close(rootfd)',
    ].join('\n');
    const b64Py = Buffer.from(pyRead, 'utf8').toString('base64');
    const remoteCmd = `python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())"`;
    const child = spawn('ssh', [...mediaSshArgs(config), remoteCmd], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const chunks = [];
    let total = 0;
    let settled = false;
    let idleTimer = null;
    const clearTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(hardTimer);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimers();
      child.kill('SIGKILL');
      reject(err);
    };
    const bumpIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(new Error('SSH outbox download stalled (45s idle)')), 45_000);
    };
    const hardTimer = setTimeout(() => fail(new Error('SSH outbox download timed out (180s)')), 180_000);
    bumpIdle();
    child.stdout.on('data', chunk => {
      if (settled) return;
      bumpIdle();
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error(`Outbox file exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.on('error', fail);
    child.on('close', code => {
      clearTimers();
      if (settled) return;
      settled = true;
      if (code !== 0) {
        return reject(new Error(`Outbox file not found or unreadable (${code}): ${clean}`));
      }
      resolve({ buffer: Buffer.concat(chunks), filename: clean });
    });
  });
}

/** Stream bounded chunks; only an explicit success trailer permits remote commit. */
export async function streamUrlToRemoteInbox(config, url, rawFilename, maxBytes, sessionKey = '') {
  const resp = await openSafeMediaResponse(url, 3, 180_000);
  const contentLength = Number(resp.headers.get('content-length') || '0');
  if (contentLength > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    const err = new Error(`File exceeds limit (${maxBytes} bytes)`);
    err.code = 'FILE_TOO_LARGE';
    err.actualBytes = contentLength;
    throw err;
  }

  const ext = path.extname(rawFilename) || guessExtFromContentType(resp.headers.get('content-type') || '', '.bin');
  const safeName = sanitizeFilename(rawFilename, ext);
  const inboxDir = remoteMediaDir(config, 'inbox', sessionKey);
  const uniqueName = `${Date.now()}_${randomBytes(3).toString('hex')}_${safeName}`;
  const remotePath = `${inboxDir}/${uniqueName}`;
  const trailer = randomBytes(16);
  const pyReceive = [
    'import os, sys, time',
    `directory = ${JSON.stringify(inboxDir)}`,
    `out = ${JSON.stringify(remotePath)}`,
    `token = bytes.fromhex('${trailer.toString('hex')}')`,
    'part = out + ".part"',
    'os.makedirs(directory, exist_ok=True)',
    'try:',
    '  with os.scandir(directory) as entries:',
    '    for entry in entries:',
    '      try:',
    '        if entry.is_file(follow_symlinks=False) and entry.stat(follow_symlinks=False).st_mtime < time.time() - 7200:',
    '          os.unlink(entry.path)',
    '      except OSError: pass',
    'except OSError: pass',
    'try:',
    '  with open(part, "xb") as fp:',
    '    tail = b""',
    '    while True:',
    '      chunk = sys.stdin.buffer.read(65536)',
    '      if not chunk: break',
    '      tail += chunk',
    '      if len(tail) > len(token):',
    '        fp.write(tail[:-len(token)])',
    '        tail = tail[-len(token):]',
    '    if tail != token: raise SystemExit(4)',
    '    fp.flush()',
    '    os.fsync(fp.fileno())',
    '  os.replace(part, out)',
    'finally:',
    '  try: os.unlink(part)',
    '  except FileNotFoundError: pass',
  ].join('\n');
  const b64Py = Buffer.from(pyReceive, 'utf8').toString('base64');
  const remoteCmd = `python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())"`;
  let child;
  try {
    child = spawn('ssh', [...mediaSshArgs(config), remoteCmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    await resp.body?.cancel?.().catch(() => {});
    throw err;
  }
  const readStderr = captureUploadStderr(child.stderr);
  child.stdout.resume();
  const controller = new AbortController();
  let transferError;
  const abortTransfer = err => {
    transferError ||= err;
    controller.abort();
    child.stdin.destroy();
    child.kill('SIGKILL');
  };
  child.stdin.on('error', abortTransfer);
  const exitPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('SSH streaming inbox upload timed out');
      abortTransfer(err);
      reject(err);
    }, 180_000);
    child.on('error', err => {
      clearTimeout(timer);
      abortTransfer(err);
      reject(err);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error(`SSH streaming inbox upload failed (${code}): ${readStderr()}`);
        abortTransfer(err);
        reject(err);
        return;
      }
      resolve();
    });
  });
  // Observe early SSH failures while the HTTP pipeline is still pending.
  void exitPromise.catch(() => {});

  let total = 0;
  const limiter = new Transform({
    transform(chunk, _enc, cb) {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error(`File exceeds limit (${maxBytes} bytes)`);
        err.code = 'FILE_TOO_LARGE';
        err.actualBytes = total;
        cb(err);
        return;
      }
      cb(null, chunk);
    },
  });

  try {
    const source = resp.body
      ? Readable.fromWeb(resp.body)
      : Readable.from([Buffer.from(await resp.arrayBuffer())]);
    await pipeline(source, limiter, child.stdin, { end: false, signal: controller.signal });
    if (transferError) throw transferError;
    // EOF alone is never success. Send the token only after the entire pipeline succeeds.
    await new Promise((resolve, reject) => {
      child.stdin.end(trailer, err => err ? reject(err) : resolve());
    });
    await exitPromise;
    return { remotePath, uniqueName, size: total };
  } catch (err) {
    const failure = err?.code === 'ABORT_ERR' && transferError ? transferError : err;
    abortTransfer(failure);
    await resp.body?.cancel?.().catch(() => {});
    await exitPromise.catch(() => {});
    throw failure;
  }
}

export async function fetchUrlWithLimit(url, maxBytes, maxRedirects = 3) {
  const resp = await openSafeMediaResponse(url, maxRedirects, 25_000);
  const contentLength = Number(resp.headers.get('content-length') || '0');
  if (contentLength > maxBytes) {
    await resp.body?.cancel?.().catch(() => {});
    throw new Error(`Media exceeds max allowed size (${maxBytes} bytes)`);
  }
  const reader = resp.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Media exceeds max allowed size (${maxBytes} bytes)`);
    return { buffer: buf, contentType: resp.headers.get('content-type') || '' };
  }
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        throw new Error(`Media exceeds max allowed size (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks), contentType: resp.headers.get('content-type') || '' };
}

export async function fetchAttachmentImageBuffer({ onebot, att, maxBytes = 5 * 1024 * 1024, log }) {
  if (!att || !(String(att.type).toLowerCase() === 'image' || isStickerAttachment(att))) return null;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return null;
  const data = att.data || {};
  let filename = data.filename || data.file_name || data.file || 'sticker';
  const finish = ({ buffer, contentType = '' }) => {
    if (!buffer?.length || buffer.length > maxBytes) return null;
    return { buffer, contentType, filename: sanitizeFilename(filename, guessExtFromContentType(contentType, '.bin')) };
  };
  if (data.url) {
    try {
      return finish(await fetchUrlWithLimit(data.url, maxBytes));
    } catch (err) {
      log?.('DEBUG', 'Sticker attachment URL fetch failed', { error: err.message });
    }
  }
  if (!onebot || !(data.file || data.file_id)) return null;
  try {
    const info = await onebot.callAction('get_image', { file: data.file || '', file_id: data.file_id || '' });
    if (!info) return null;
    filename = info.file_name || info.filename || filename;
    if (info.base64) {
      const raw = String(info.base64);
      const dataUrl = raw.match(/^data:(image\/[^;,]+);base64,/i);
      const encoded = raw.replace(/^data:[^,]*,|^base64:\/\//i, '').replace(/\s/g, '');
      if (encoded.length > 4 * Math.ceil(maxBytes / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return null;
      return finish({ buffer: Buffer.from(encoded, 'base64'), contentType: dataUrl?.[1] || info.content_type || '' });
    }
    if (info.url) return finish(await fetchUrlWithLimit(info.url, maxBytes));
  } catch (err) {
    log?.('DEBUG', 'Sticker attachment download failed', { error: err.message });
  }
  return null;
}

export async function sendStickerBubble({ onebot, targetType, targetId, sessionKey, filePath, summary = '[动画表情]', log }) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error('Sticker must be a file no larger than 5MB');
    const buf = await fs.promises.readFile(filePath);
    if (!buf.length || buf.length > 5 * 1024 * 1024) throw new Error('Sticker is empty or exceeds 5MB');
    const message = [{ type: 'image', data: { file: 'base64://' + buf.toString('base64'), sub_type: 1, summary } }];
    const resp = targetType === 'group'
      ? await onebot.callAction('send_group_msg', { group_id: Number(targetId), message })
      : await onebot.callAction('send_private_msg', { user_id: Number(targetId), message });
    onebot.recordOutgoingMessage({ sessionKey, isGroup: targetType === 'group', groupId: targetType === 'group' ? targetId : null, text: summary, messageId: resp?.message_id ?? null });
    return resp;
  } catch (err) {
    log?.('WARN', 'Failed to send sticker bubble', { sessionKey, error: err.message });
    throw err;
  }
}

export async function ingestIncomingAttachments({
  onebot,
  config,
  msg,
  stickerCache = null,
  approvedOversize = false,
  approvedFileNames = null,
  deepInspectStickers = false,
  log,
}) {
  const results = [];
  const attachments = msg.attachments || [];
  const isGroupNonAdmin = Boolean(msg.isGroup && !config?.adminIds?.has?.(String(msg.userId ?? '')));
  const maxAttachments = isGroupNonAdmin ? 3 : 4;
  const imageByteCap = isGroupNonAdmin ? GROUP_MAX_IMAGE_BYTES : MAX_IMAGE_BYTES;
  const groupDefaultFileBytes = Math.min(GROUP_MAX_FILE_BYTES, (config?.groupMaxFileMb || 50) * 1024 * 1024);
  const approvedHardFileBytes = Math.min(APPROVED_MAX_FILE_BYTES, (config?.approvedMaxFileMb || 200) * 1024 * 1024);
  let count = 0;

  for (const att of attachments) {
    const type = String(att?.type || '').toLowerCase();
    if (type === 'face') continue;
    if (count >= maxAttachments) break;
    const data = att?.data || {};
    const canDownloadAsImage =
      type === 'image' || ((type === 'mface' || type === 'marketface') && Boolean(data.url));

    if (isStickerAttachment(att) && (!deepInspectStickers || !canDownloadAsImage)) {
      count++;
      const label = await resolveStickerDescription({
        att,
        config,
        cache: stickerCache,
        log,
        fetchBuffer: async cap => {
          let url = data.url || '';
          if (!url && (data.file || data.file_id)) {
            const info = await onebot.callAction('get_image', {
              file: data.file || '',
              file_id: data.file_id || '',
            });
            if (info?.base64) {
              const buf = Buffer.from(info.base64, 'base64');
              return buf.length <= cap ? { buffer: buf, contentType: 'image/jpeg' } : null;
            }
            url = info?.url || '';
          }
          if (url && /^https?:\/\//i.test(url)) return await fetchUrlWithLimit(url, cap);
          return null;
        },
      });
      results.push({ type: 'sticker', label });
      continue;
    }

    if (canDownloadAsImage) {
      count++;
      try {
        let url = data.url || '';
        let base64Data = '';
        let rawName = data.file || data.filename || 'image.png';
        if (!url && (data.file || data.file_id)) {
          try {
            const info = await onebot.callAction('get_image', {
              file: data.file || '',
              file_id: data.file_id || '',
            });
            url = info?.url || '';
            base64Data = info?.base64 || '';
            rawName = info?.file_name || info?.file || rawName;
          } catch (e) {
            log?.('WARN', 'get_image failed', { error: e.message });
          }
        }
        let buffer = null;
        let ext = path.extname(rawName) || '.png';
        if (base64Data) {
          buffer = Buffer.from(base64Data, 'base64');
          if (buffer.length > imageByteCap) throw new Error(`图片过大（上限 ${Math.round(imageByteCap / 1048576)}MB）`);
        } else if (url && /^https?:\/\//i.test(url)) {
          const fetched = await fetchUrlWithLimit(url, imageByteCap);
          buffer = fetched.buffer;
          ext = path.extname(rawName) || guessExtFromContentType(fetched.contentType, '.png');
        }
        if (buffer && buffer.length > 0) {
          const uploaded = await uploadBufferToRemoteInbox(config, buffer, sanitizeFilename(rawName, ext), msg.sessionKey);
          results.push({ type: 'image', remotePath: uploaded.remotePath, name: uploaded.uniqueName, size: uploaded.size });
        } else {
          results.push({ type: 'image', error: '无法下载图片', rawName });
        }
      } catch (err) {
        log?.('WARN', 'Failed to ingest incoming image', { error: err.message });
        results.push({ type: 'image', error: err.message });
      }
    } else if (type === 'file') {
      count++;
      try {
        let url = data.url || '';
        const rawName = data.name || data.file || data.file_name || 'file.bin';
        const fileId = data.file_id || data.id || '';
        const declaredSize = Number(data.file_size || data.size || 0);
        const thisFileApproved = approvedOversize && (!approvedFileNames || approvedFileNames.has(rawName));
        const fileByteCap = isGroupNonAdmin
          ? (thisFileApproved ? approvedHardFileBytes : Math.min(groupDefaultFileBytes, approvedHardFileBytes))
          : approvedHardFileBytes;

        if (isGroupNonAdmin && !thisFileApproved && isBlockedGroupFileExt(rawName)) {
          results.push({
            type: 'file',
            error: `群聊默认不支持压缩包/可执行/大视频类文件（${rawName}），以防服务器内存或磁盘爆炸`,
            rawName,
          });
          continue;
        }
        if (declaredSize > approvedHardFileBytes) {
          results.push({
            type: 'file',
            error: `文件过大（${(declaredSize / 1048576).toFixed(1)}MB），超过服务器硬上限 ${Math.round(approvedHardFileBytes / 1048576)}MB`,
            rawName,
          });
          continue;
        }
        if (isGroupNonAdmin && !thisFileApproved && declaredSize > groupDefaultFileBytes) {
          results.push({ type: 'file', needsApproval: true, rawName, sizeBytes: declaredSize });
          continue;
        }

        if (!url && fileId) {
          try {
            if (msg.isGroup && msg.groupId) {
              const info = await onebot.callAction('get_group_file_url', {
                group_id: Number(msg.groupId),
                file_id: String(fileId),
                busid: data.busid ?? 102,
              });
              url = info?.url || '';
            } else {
              const info = await onebot.callAction('get_private_file_url', {
                user_id: Number(msg.userId),
                file_id: String(fileId),
                file_hash: data.file_hash || '',
              });
              url = info?.url || '';
            }
          } catch (e) {
            log?.('WARN', 'get_*_file_url failed', { error: e.message });
          }
        }

        if (url && /^https?:\/\//i.test(url)) {
          try {
            const uploaded = await streamUrlToRemoteInbox(config, url, rawName, fileByteCap, msg.sessionKey);
            results.push({ type: 'file', remotePath: uploaded.remotePath, name: rawName, size: uploaded.size });
          } catch (streamErr) {
            if (
              streamErr.code === 'FILE_TOO_LARGE' &&
              isGroupNonAdmin &&
              !thisFileApproved &&
              (streamErr.actualBytes || 0) <= approvedHardFileBytes
            ) {
              results.push({ type: 'file', needsApproval: true, rawName, sizeBytes: streamErr.actualBytes || 0 });
            } else {
              throw streamErr;
            }
          }
        } else {
          results.push({ type: 'file', name: rawName, error: '未获取到文件下载链接' });
        }
      } catch (err) {
        log?.('WARN', 'Failed to ingest incoming file', { error: err.message });
        results.push({ type: 'file', error: err.message });
      }
    }
  }
  return results;
}

export async function resolveQuotedMessage({ onebot, msg, log }) {
  if (!msg.replyId) return null;
  const cached = onebot.findCachedMessage?.(msg.sessionKey, msg.replyId);
  if (cached) {
    return {
      messageId: msg.replyId,
      userId: cached.userId,
      nickname: cached.nickname,
      text: cached.text,
      isSelf: cached.userId === cached.selfId,
      attachments: cached.attachments || [],
    };
  }
  try {
    const raw = await onebot.callAction('get_msg', { message_id: Number(msg.replyId) || msg.replyId });
    if (!raw) return null;
    if (msg.isGroup) {
      if (raw.message_type !== 'group' || String(raw.group_id ?? '') !== String(msg.groupId ?? '')) return null;
    } else {
      const rawSender = String(raw.sender?.user_id ?? raw.user_id ?? '');
      if (raw.message_type === 'group' || !rawSender) return null;
      if (rawSender !== String(msg.userId)) {
        const rawTarget = String(raw.target_id ?? '');
        if (!(onebot.selfId && rawSender === String(onebot.selfId) && rawTarget === String(msg.userId))) return null;
      }
    }
    const senderId = String(raw.sender?.user_id ?? raw.user_id ?? '');
    const nickname = String(raw.sender?.card || raw.sender?.nickname || senderId || 'unknown');
    const parsed = onebot.parseEvent ? onebot.parseEvent(raw) : { text: String(raw.raw_message || ''), attachments: [] };
    return {
      messageId: String(msg.replyId),
      userId: senderId,
      nickname,
      text: parsed.text,
      isSelf: Boolean(onebot.selfId && senderId === onebot.selfId),
      attachments: parsed.attachments || [],
    };
  } catch (err) {
    log?.('WARN', 'Failed to resolve reply via get_msg', { replyId: msg.replyId, error: err.message });
    return null;
  }
}

const groupOutboundMediaHistory = new Map();
const GROUP_OUTBOUND_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const GROUP_OUTBOUND_FILE_MAX_BYTES = 2 * 1024 * 1024;
const GROUP_OUTBOUND_MEDIA_RATE_MAX = 5;
const GROUP_OUTBOUND_MEDIA_RATE_WINDOW_MS = 10 * 60_000;
let nextGroupMediaSweep = 0;

function sweepGroupMediaHistory(now) {
  if (now < nextGroupMediaSweep) return;
  nextGroupMediaSweep = now + 60_000;
  for (const [id, timestamps] of groupOutboundMediaHistory) {
    if (!timestamps.length || now - timestamps.at(-1) >= GROUP_OUTBOUND_MEDIA_RATE_WINDOW_MS) {
      groupOutboundMediaHistory.delete(id);
    }
  }
}

export async function sendOutboundMedia({ onebot, config, targetType, targetId, sessionKey = '', directives, log }) {
  for (const item of directives) {
    try {
      if (item.kind !== 'image' && item.kind !== 'file') continue;
      if (targetType === 'group') {
        const gid = String(targetId);
        const now = Date.now();
        sweepGroupMediaHistory(now);
        const prev = (groupOutboundMediaHistory.get(gid) || []).filter(
          ts => now - ts < GROUP_OUTBOUND_MEDIA_RATE_WINDOW_MS
        );
        if (prev.length >= GROUP_OUTBOUND_MEDIA_RATE_MAX) {
          try { await log?.('WARN', 'Group outbound media rate limit exceeded; skipping send', { groupId: gid, ref: item.ref }); } catch {}
          continue;
        }
        // Reserve synchronously so concurrent image/file sends share the same limit.
        prev.push(now);
        groupOutboundMediaHistory.set(gid, prev);
      }

      if (item.kind === 'image') {
        const imgMaxBytes = targetType === 'group' ? GROUP_OUTBOUND_IMAGE_MAX_BYTES : MAX_IMAGE_BYTES;
        const { buffer } = /^https?:\/\//i.test(item.ref)
          ? await fetchUrlWithLimit(item.ref, imgMaxBytes)
          : await downloadBufferFromRemoteOutbox(config, item.ref, imgMaxBytes, sessionKey);
        const fileSpec = `base64://${buffer.toString('base64')}`;
        const message = [{ type: 'image', data: { file: fileSpec } }];
        if (targetType === 'group') {
          await onebot.callAction('send_group_msg', { group_id: Number(targetId), message });
        } else {
          await onebot.callAction('send_private_msg', { user_id: Number(targetId), message });
        }
      } else if (item.kind === 'file') {
        const outboxMax = targetType === 'group' ? GROUP_OUTBOUND_FILE_MAX_BYTES : 10 * 1024 * 1024;
        const { buffer, filename } = await downloadBufferFromRemoteOutbox(config, item.ref, outboxMax, sessionKey);
        const fileSpec = `base64://${buffer.toString('base64')}`;
        if (targetType === 'group') {
          await onebot.callAction('upload_group_file', {
            group_id: Number(targetId),
            file: fileSpec,
            name: filename,
            upload_file: true,
          });
        } else {
          await onebot.callAction('upload_private_file', {
            user_id: Number(targetId),
            file: fileSpec,
            name: filename,
            upload_file: true,
          });
        }
      }
    } catch (err) {
      try {
        await log?.('ERROR', 'Failed to send outbound media', {
          kind: item?.kind, ref: item?.ref, error: err?.message ?? String(err),
        });
      } catch {}
    }
  }
}

import { createDecipheriv as createStickerDecipher } from 'node:crypto';
import { get as stickerHttpGet } from 'node:http';
import { get as stickerHttpsGet } from 'node:https';
import { lookup as stickerDnsLookup } from 'node:dns';
import { BlockList as StickerBlockList, isIP as stickerIsIP } from 'node:net';

const stickerBlockedNetworks = new StickerBlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) stickerBlockedNetworks.addSubnet(address, prefix, 'ipv4');

function stickerDownloadUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 16384 || /[\x00-\x20\x7f\\]/u.test(value)) throw new Error('Invalid sticker URL');
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid sticker URL'); }
  const host = url.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || stickerIsIP(host) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*(?:tc\.qq\.com|qpic\.cn|weixin\.qq\.com)$/u.test(host)) {
    throw new Error('Disallowed sticker URL or host');
  }
  url.hash = '';
  return url;
}

function lookupStickerAddress(host, options, callback) {
  stickerDnsLookup(host, { family: 4, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const valid = addresses.filter(a => stickerIsIP(a.address) === 4 && !stickerBlockedNetworks.check(a.address, 'ipv4'));
    if (!valid.length || valid.length !== addresses.length) return callback(new Error('Blocked sticker DNS address'));
    if (options.all) return callback(null, valid);
    callback(null, valid[0].address, 4);
  });
}

// Resolve and validate the address in the socket lookup itself to prevent DNS rebinding.
function requestStickerStream(url, { headers, signal }) {
  return new Promise((resolve, reject) => {
    const get = url.protocol === 'https:' ? stickerHttpsGet : stickerHttpGet;
    const request = get(url, { headers, signal, agent: false, family: 4, lookup: lookupStickerAddress }, response => {
      resolve({ status: response.statusCode, ok: response.statusCode === 200,
        headers: { get: name => response.headers[name.toLowerCase()] }, body: response });
    });
    request.once('error', reject);
  });
}

function weChatStickerMime(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  const head = buffer.toString('latin1', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

async function readStickerStream(response, maxBytes) {
  const body = response?.body;
  try {
    if (!response?.ok || response.redirected || (response.status != null && response.status !== 200)) throw new Error('Sticker HTTP request failed');
    if (Number(response.headers?.get?.('content-length')) > maxBytes) throw new Error('Sticker exceeds size limit');
    if (!body) throw new Error('Missing sticker response stream');
    const chunks = [];
    let size = 0;
    const append = chunk => {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > maxBytes - size) throw new Error('Sticker exceeds size limit');
      size += chunk.byteLength;
      if (chunk.byteLength) chunks.push(Buffer.from(chunk));
    };
    if (typeof body.getReader === 'function') {
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          append(value);
        }
      } finally { reader.releaseLock?.(); }
    } else if (typeof body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of body) append(chunk);
    } else throw new Error('Unsupported sticker response stream');
    return Buffer.concat(chunks, size);
  } catch (error) {
    try { body?.destroy?.(); } catch {}
    try { await body?.cancel?.(); } catch {}
    throw error;
  }
}

export async function fetchWeChatStickerBuffer(att, { maxBytes = 5 * 1024 * 1024, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) throw new Error('Invalid sticker download limits');
  const failures = [];
  for (const field of ['cdnUrl', 'thumbUrl', 'encryptUrl']) {
    if (!att?.[field]) continue;
    let url;
    try { url = stickerDownloadUrl(att[field]); }
    catch { failures.push(`${field}: disallowed URL`); continue; }
    const encrypted = field === 'encryptUrl';
    if (encrypted && (typeof att.aesKey !== 'string' || !/^[a-f0-9]{32}$/i.test(att.aesKey))) {
      failures.push(`${field}: invalid AES key`); continue;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const options = { redirect: 'error', signal: controller.signal, headers: { 'User-Agent': 'MicroMessenger Client', 'Accept-Encoding': 'identity' } };
    let stage = 'download failed';
    try {
      const operation = (async () => {
        const response = fetchImpl === globalThis.fetch
          ? await requestStickerStream(url, options)
          : await fetchImpl(url.href, options);
        stage = 'HTTP or size check failed';
        return readStickerStream(response, maxBytes);
      })();
      let buffer = await Promise.race([operation, new Promise((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new Error('Sticker timeout')), { once: true });
      })]);
      if (encrypted) {
        stage = 'AES decryption failed';
        if (!buffer.length || buffer.length % 16) throw new Error('Invalid ciphertext length');
        const key = Buffer.from(att.aesKey, 'hex');
        const decipher = createStickerDecipher('aes-128-cbc', key, key);
        buffer = Buffer.concat([decipher.update(buffer), decipher.final()]);
      }
      stage = 'invalid image signature';
      const contentType = weChatStickerMime(buffer);
      if (!contentType || buffer.length > maxBytes) throw new Error('Invalid sticker image');
      return { buffer, contentType };
    } catch {
      failures.push(`${field}: ${controller.signal.aborted ? 'timeout' : stage}`);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  throw new Error(`WeChat sticker download failed: ${failures.join(', ') || 'no usable URL'}`);
}
