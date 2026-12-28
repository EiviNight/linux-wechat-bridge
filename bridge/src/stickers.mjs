import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const GENERIC_SUMMARIES = new Set([
  '[图片]',
  '[动画表情]',
  '[动图表情]',
  '[表情]',
  '[表情包]',
  '[超级表情]',
  '[魔法表情]',
  '[商城表情]',
  '[image]',
]);

/** Detect QQ stickers without treating built-in small faces as attachments. */
export function isStickerAttachment(att) {
  if (!att || typeof att !== 'object') return false;
  const type = String(att.type || '').toLowerCase();
  const data = (att.data && typeof att.data === 'object') ? att.data : {};
  if (type === 'face') return false;
  if (type === 'sticker' || type === 'mface' || type === 'marketface') return true;
  if (type !== 'image') return false;
  if (Number(data.sub_type) === 1 || String(data.sub_type) === '1') return true;
  if (data.emoji_id || data.emoji_package_id || data.key) return true;
  const summary = String(data.summary || '').trim();
  if (summary && summary !== '[图片]') {
    if (GENERIC_SUMMARIES.has(summary)) return true;
    if (/^\[[^\]]{1,12}\]$/.test(summary)) return true;
  }
  return false;
}

export function wantsImageLookback(cleanText) {
  const text = String(cleanText || '').trim().replace(/[\s\p{Cf}]+/gu, '');
  if (!text) return false;
  const reference = /参考图|参考画风|参考风格|参考一下|参考这个|参考这张|照着|照这|照图|仿照|按照?这(?:个|张|幅|种|样)|按照?那(?:个|张|幅|种|样)|跟这(?:个|张|幅|种)|和这(?:个|张|幅|种)|像这(?:个|张|幅|种)|这种风格|这个风格|画风|风格.{0,12}(?:类似|一样|相似|参考|这种|这个)|类似.{0,8}(?:图|风格|画风)|这张|这幅|这图|这个图|那张图|那个图|上图|原图|配图|刚才.{0,8}图|上面.{0,8}图|下面.{0,8}图|图片|截图|看图|图生图|以图生图/iu;
  if (reference.test(text)) return true;
  if (/改图|修图|抠图|重绘|重画|重做|重新(?:做|画|绘|生成|制作|设计|来|改)|再(?:做|画|生成|改)一(?:次|遍|版)|画成|改成|换成|换个(?:风格|背景|颜色|姿势|画风|发型|表情|衣服|版本)|加上|去掉|删掉.{0,8}(?:背景|水印|文字)|换背景|二次元化|娘化|拟人化|美化一下|润色一下|[pＰ](?:一下|下|图|成|掉)|ai味|复古(?:风|\d{2,4}年代)|\d{2,4}年代(?:风格|画风)/iu.test(text)) return true;
  if (/好不好看|好看|帅不帅|漂亮吗|可爱吗|好不好看|怎么样|咋样|评价|点评|这是谁|这是什么|这是啥|这啥|好不好看|认得|认识|看一下这|看看这|这人是谁/iu.test(text)) return true;
  if (/(?:画|生图|生成|绘制|作图).{0,12}(?:类似|一样|相似|同款|同风格|参考)|(?:参考|类似|同款|相似).{0,12}(?:画|生图|生成|绘制|作图)/iu.test(text)) return true;
  return /^(?:请|麻烦|帮我|帮忙|给我|能不能|可以|再|你)*(?:画|画下|画一下|生图|生成|参考|重新|换个|换一下|风格|类似)(?:吗|呢|呀|啊|呗|吧|喵|[？?！!。])*$/iu.test(text.replace(/[@＠][^\s，。！？,!?]{1,24}(?=[，。！？,!?])/gu, ''));
}

export function wantsFileOrImageLookback(cleanText, mode = 'any') {
  const text = String(cleanText || '').trim();
  if (mode === 'image') return wantsImageLookback(text);
  return /(文件|文档|表格|日志|代码|脚本|pdf|csv|图片|截图|这张|那个图|上面那|刚才发|帮我看|看一下|总结一下|表情包)/i.test(text) || wantsImageLookback(text);
}

export function extractNativeStickerLabel(att) {
  const data = (att?.data && typeof att.data === 'object') ? att.data : {};
  const summary = String(data.summary || '').trim();
  if (summary && !GENERIC_SUMMARIES.has(summary)) {
    const inner = summary.replace(/^\[|\]$/g, '').trim();
    if (inner && inner.length <= 24) return inner;
  }
  return '';
}

export function getStickerCacheKey(att) {
  const data = (att?.data && typeof att.data === 'object') ? att.data : {};
  if (data.emoji_id) return `emoji:${data.emoji_package_id || ''}:${data.emoji_id}`;
  const wechatMd5 = typeof att?.md5 === 'string' ? att.md5.trim() : '';
  if (/^[a-fA-F0-9]{32}$/.test(wechatMd5)) return `md5:${wechatMd5.toUpperCase()}`;
  const rawFile = String(data.file || data.file_name || '').trim();
  const md5Match = rawFile.match(/^([a-fA-F0-9]{32})(?:\.[a-z0-9]+)?$/);
  if (md5Match) return `md5:${md5Match[1].toUpperCase()}`;
  return '';
}

const STICKER_LOCK_STALE_MS = 30_000;

function readStickerLock(lockPath) {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid sticker lock directory');
  const ownerPath = path.join(lockPath, 'owner.json');
  let raw = null;
  let owner = null;
  try {
    const ownerStat = fs.lstatSync(ownerPath);
    if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) throw new Error('Invalid sticker lock owner file');
    raw = fs.readFileSync(ownerPath, 'utf8');
    try { owner = JSON.parse(raw); } catch {}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { stat, raw, owner };
}

function staleStickerLock(snapshot) {
  const { owner, stat } = snapshot;
  const createdAt = Number.isFinite(owner?.createdAt) ? owner.createdAt : stat.mtimeMs;
  if (Date.now() - createdAt > STICKER_LOCK_STALE_MS) return true;
  if (process.platform !== 'win32' && Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
    try { process.kill(owner.pid, 0); }
    catch (error) { return error.code === 'ESRCH'; }
  }
  return false;
}

function retireStickerLock(lockPath, snapshot) {
  const guard = path.join(lockPath, '.retiring');
  try {
    fs.mkdirSync(guard, { mode: 0o700 });
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.code !== 'EEXIST') throw error;
    const stat = fs.lstatSync(guard, { throwIfNoEntry: false });
    if (stat?.isDirectory() && !stat.isSymbolicLink() && Date.now() - stat.mtimeMs > STICKER_LOCK_STALE_MS) {
      try { fs.rmdirSync(guard); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    return false;
  }
  let moved = false;
  try {
    const current = readStickerLock(lockPath);
    if (!current || current.raw !== snapshot.raw || current.stat.dev !== snapshot.stat.dev ||
        current.stat.ino !== snapshot.stat.ino || current.stat.birthtimeMs !== snapshot.stat.birthtimeMs) return false;
    const retired = `${lockPath}.retired-${randomUUID()}`;
    fs.renameSync(lockPath, retired);
    moved = true;
    try { fs.rmSync(retired, { recursive: true, force: true }); }
    catch (error) { console.warn('[sticker-lock] Retired lock cleanup failed', retired, error.message); }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  } finally {
    if (!moved) {
      try { fs.rmdirSync(guard); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

export function withStickerWriteLock(lockPath, fn, timeoutMs = 3000) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  const ownerPath = path.join(lockPath, 'owner.json');
  for (;;) {
    try {
      fs.mkdirSync(lockPath, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const snapshot = readStickerLock(lockPath);
      if (!snapshot || (staleStickerLock(snapshot) && retireStickerLock(lockPath, snapshot))) continue;
      if (Date.now() >= deadline) throw new Error('Sticker write lock timeout');
      Atomics.wait(wait, 0, 0, 10);
      continue;
    }
    try {
      fs.writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), token }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      try { fs.rmSync(ownerPath, { force: true }); } catch {}
      try { fs.rmdirSync(lockPath); } catch {}
      throw error;
    }
    break;
  }
  const assertOwned = () => {
    if (readStickerLock(lockPath)?.owner?.token !== token) throw new Error('Sticker write lock ownership lost');
  };
  try {
    assertOwned();
    const result = fn(assertOwned);
    if (result && typeof result.then === 'function') throw new Error('Sticker write transaction must be synchronous');
    return result;
  } finally {
    const releaseDeadline = Date.now() + 1000;
    for (;;) {
      const snapshot = readStickerLock(lockPath);
      if (snapshot?.owner?.token !== token || retireStickerLock(lockPath, snapshot)) break;
      if (Date.now() >= releaseDeadline) {
        console.warn('[sticker-lock] Unable to release lock immediately', lockPath);
        break;
      }
      Atomics.wait(wait, 0, 0, 10);
    }
  }
}

export class StickerCache {
  constructor(filePath, { maxEntries = 2000 } = {}) {
    this.filePath = filePath;
    this.maxEntries = Number.isSafeInteger(maxEntries) && maxEntries >= 0 ? maxEntries : 2000;
    this.map = new Map();
    this._pending = new Map();
    this._load();
  }

  _trim(map) {
    while (map.size > this.maxEntries && map.size > 0) {
      map.delete(map.keys().next().value);
    }
  }

  _readDisk() {
    const result = new Map();
    if (!this.filePath) return result;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return result;
      throw error;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'string' && v.trim()) result.set(k, v.trim());
      }
    }
    return result;
  }

  _load() {
    try {
      this.map = this._readDisk();
      this._trim(this.map);
    } catch {
      // Cache read failures are non-fatal.
    }
  }

  _save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      withStickerWriteLock(`${this.filePath}.lock`, assertOwned => {
        const merged = this._readDisk();
        for (const [key, value] of this._pending) {
          const current = value === null ? merged.get(key) : value;
          if (current === undefined) continue;
          merged.delete(key);
          merged.set(key, current);
        }
        this._trim(merged);
        const tmp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
        try {
          fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(merged), null, 2), { encoding: 'utf8', flag: 'wx' });
          assertOwned();
          fs.renameSync(tmp, this.filePath);
          this.map = merged;
          this._pending.clear();
        } finally {
          try { fs.rmSync(tmp, { force: true }); } catch {}
        }
      });
    } catch (error) {
      // Keep unsaved changes for the next write without growing indefinitely.
      this._trim(this._pending);
      console.warn('[sticker-cache] Cache persistence failed', error.message);
    }
  }

  get(key) {
    if (!key || !this.map.has(key)) return '';
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    if (this.filePath) {
      const pending = this._pending.get(key) ?? null;
      this._pending.delete(key);
      this._pending.set(key, pending);
    }
    return val;
  }

  set(key, description) {
    const clean = String(description || '').trim().slice(0, 60);
    if (!key || !clean) return;
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, clean);
    this._trim(this.map);
    if (this.filePath) {
      this._pending.delete(key);
      this._pending.set(key, clean);
    }
    this._save();
  }

  get size() {
    return this.map.size;
  }
}

export function detectImageMime(buffer, fallbackContentType = '') {
  if (buffer && buffer.length >= 12) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  }
  if (fallbackContentType === null) return '';
  if (/^image\/(png|jpeg|jpg|webp|gif)(?:\s*;|$)/i.test(fallbackContentType || '')) {
    return fallbackContentType.split(';')[0].trim().toLowerCase();
  }
  return 'image/jpeg';
}

const DEEP_INSPECT_RE = /(啥意思|什么意思|啥梗|什么梗|讲的啥|讲啥|写的啥|写了啥|什么字|啥字|仔细看|亲自看|放大看|详细看|解释一下|翻译一下|图里.*(是啥|是什么|写的|有啥)|看不清|这是谁|是谁|此乃何物|何物|感想|评价|认不认得|认得|认识|长啥样|长什么样|画的|出处|哪部|看图|这张图|这个图|上面.*图|刚才.*图|图片|截图|看.*表情|分析.*表情|描述.*表情|动图里|梗图里)/i;
const STICKER_MENTION_RE = /(表情|表情包|动图|梗图|这张|这个图|那个图|上面那|刚才那)/i;

export function wantsDeepStickerInspect(cleanText, { hasOwnSticker = false, hasQuotedSticker = false } = {}) {
  const txt = String(cleanText || '').trim();
  if (!txt) return false;
  if (hasOwnSticker || hasQuotedSticker) {
    return DEEP_INSPECT_RE.test(txt) || /(看看|看下|帮我看|这是啥|这是什么|什么东西)/i.test(txt);
  }
  return DEEP_INSPECT_RE.test(txt) && STICKER_MENTION_RE.test(txt);
}

const stickerDeepInspectCache = new Map();
const STICKER_DEEP_INSPECT_CACHE_LIMIT = 64;
const STICKER_DEEP_INSPECT_PROMPT = '判断用户是否需要亲自细看表情包/图片细节（认角色/出处、读图中文字、解梗、评画风、照图改图等）；仅顺手带情绪表情或纯感叹大笑返回 false。只输出严格 JSON：{"deep":true} 或 {"deep":false}';

export async function judgeStickerDeepInspect({
  text = '',
  hasOwnSticker = false,
  hasQuotedSticker = false,
  isDirect = false,
  config = null,
  signal = null,
  fetchImpl = fetch,
} = {}) {
  const cleanText = String(text ?? '').trim();

  // 直接引用表情本身就是明确的结构信号，包括没有正文的直接引用。
  if (hasQuotedSticker && isDirect) return true;
  if (!cleanText) return false;

  const fallback = () => wantsDeepStickerInspect(cleanText, {
    hasOwnSticker,
    hasQuotedSticker,
  });
  const apiKey = String(config?.siliconflowApiKey ?? '').trim();
  if (!apiKey || signal?.aborted) return fallback();

  const apiBase = String(config?.siliconflowApiBase ?? '').trim().replace(/\/+$/, '');
  if (!apiBase) return fallback();
  const model = config.heartflowJudgeModel || 'Qwen/Qwen3-8B';
  const cacheKey = JSON.stringify([
    apiBase,
    model,
    Boolean(hasOwnSticker),
    Boolean(hasQuotedSticker),
    cleanText,
  ]);

  if (stickerDeepInspectCache.has(cacheKey)) {
    const cached = stickerDeepInspectCache.get(cacheKey);
    stickerDeepInspectCache.delete(cacheKey);
    stickerDeepInspectCache.set(cacheKey, cached);
    return cached;
  }

  try {
    const timeoutSignal = AbortSignal.timeout(3000);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const context = hasQuotedSticker
      ? '用户引用了一张表情包。请判断正文是否需要查看这张表情包。'
      : hasOwnSticker
        ? '用户在这条消息中附带了一张表情包。'
        : '当前消息没有附图或引用。仅在用户需要查看之前发送的表情包时返回 true，普通文件或普通图片的回溯请求返回 false。';
    const response = await fetchImpl(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        enable_thinking: false,
        temperature: 0,
        max_tokens: 20,
        messages: [
          { role: 'system', content: `${STICKER_DEEP_INSPECT_PROMPT}\n${context}` },
          { role: 'user', content: cleanText },
        ],
      }),
      signal: requestSignal,
    });
    if (!response.ok) return fallback();
    const payload = await response.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || requestSignal.aborted) return fallback();
    const parsed = JSON.parse(content.trim());
    if (typeof parsed?.deep !== 'boolean') return fallback();

    // 仅缓存成功的语义判定，避免网络异常或解析异常污染缓存。
    stickerDeepInspectCache.delete(cacheKey);
    stickerDeepInspectCache.set(cacheKey, parsed.deep);
    while (stickerDeepInspectCache.size > STICKER_DEEP_INSPECT_CACHE_LIMIT) {
      stickerDeepInspectCache.delete(stickerDeepInspectCache.keys().next().value);
    }
    return parsed.deep;
  } catch {
    return fallback();
  }
}

export async function captionStickerWithVlm({ buffer, contentType, config }) {
  if (!config?.siliconflowApiKey || !config?.stickerVlmModel) return '';
  const mime = detectImageMime(buffer, contentType);
  const b64 = buffer.toString('base64');
  const url = `${config.siliconflowApiBase.replace(/\/+$/, '')}/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.siliconflowApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.stickerVlmModel,
      temperature: 0.2,
      max_tokens: 36,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:${mime};base64,${b64}`, detail: 'low' } },
            {
              type: 'text',
              text: '用不超过12字的极简短语概括该聊天表情包的意思、情绪或关键配字（如：震惊猫猫配字"啊？"、狗头滑稽、无语流汗）；仅输出纯文本，不带句号。',
            },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!resp.ok) return '';
  const data = await resp.json();
  return String(data?.choices?.[0]?.message?.content || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[。！!]+$/g, '')
    .trim()
    .slice(0, 32);
}

export async function resolveStickerDescription({ att, fetchBuffer, config, cache, log }) {
  const nativeLabel = extractNativeStickerLabel(att);
  if (nativeLabel) return `[表情包: ${nativeLabel}]`;

  const key = getStickerCacheKey(att);
  if (key && cache) {
    const cached = cache.get(key);
    if (cached) return `[表情包: ${cached}]`;
  }

  if (config?.stickerCaptionMode === 'vlm' && fetchBuffer && config?.siliconflowApiKey) {
    try {
      const fetched = await fetchBuffer(2 * 1024 * 1024);
      if (fetched?.buffer?.length > 0) {
        const shaKey = `sha256:${createHash('sha256').update(fetched.buffer).digest('hex').slice(0, 24)}`;
        const shaHit = cache?.get(shaKey);
        if (shaHit) {
          if (key) cache?.set(key, shaHit);
          return `[表情包: ${shaHit}]`;
        }
        const desc = await captionStickerWithVlm({
          buffer: fetched.buffer,
          contentType: fetched.contentType,
          config,
        });
        if (desc) {
          if (key) cache?.set(key, desc);
          cache?.set(shaKey, desc);
          return `[表情包: ${desc}]`;
        }
      }
    } catch {
      // Download errors can contain signed CDN URLs or other private metadata.
      log?.('WARN', 'Optional sticker VLM captioning failed; falling back to tag');
    }
  }
  return '[动画表情]';
}
