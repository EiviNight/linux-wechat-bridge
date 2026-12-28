import { chunkReply } from './chunker.mjs';

const MEDIA_TAG_RE = /\[ATTACH_(IMG|IMAGE|FILE):([^\]]+)\]/g;
const CTRL_TAG_RE = /\[CTRL:([^\]]+)\]/g;

export function isSkipOnlyReply(text) {
  return /^(?:\[SKIP\][\s。！？!?~～.,，…、；;|]*)+$/i.test(String(text ?? '').trim());
}

export function stripSkipTokens(text) {
  return String(text ?? '').replace(/\[SKIP\]/gi, '').trim();
}

export function extractMediaDirectives(rawText) {
  const directives = [];
  const cleaned = String(rawText ?? '').replace(MEDIA_TAG_RE, (match, kind, ref) => {
    const target = String(ref || '').trim();
    // Ignore obvious prose/documentation placeholders.
    if (!target || /^\.+$/.test(target) || /^<.*>$/.test(target) || target === '文件名') {
      return match;
    }
    const normalizedKind = kind === 'FILE' ? 'file' : 'image';
    directives.push({ kind: normalizedKind, ref: target });
    return '';
  });
  return { text: cleaned.trim(), directives };
}

export function extractStickerDirectives(rawText) {
  const stickers = [];
  const text = String(rawText ?? '').replace(/\[STICKER:([^\]]+)\]/gi, (_, body) => {
    const query = body.trim();
    if (stickers.length === 0 && query && !/^<.*>$/.test(query) && !/^\.+$/.test(query)) stickers.push(query);
    return '';
  }).trim();
  return { text, stickers };
}

export function isChatControl({ action, args }) {
  return Array.isArray(args) && args.length === 1 &&
    ((action === 'hiss' && ['on', 'off'].includes(args[0])) ||
      (action === 'sticker' && args[0] === 'feed'));
}

export function extractControlDirectives(rawText) {
  const controls = [];
  const cleaned = String(rawText ?? '').replace(CTRL_TAG_RE, (_, body) => {
    const parts = String(body || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length > 0) controls.push({ action: parts[0].toLowerCase(), args: parts.slice(1) });
    return '';
  });
  return { text: cleaned.trim(), controls };
}

export function extractNeonRequestDirectives(rawText) {
  const input = String(rawText ?? '');
  const requests = [];
  const openRe = /\[NEON_REQ(?:UEST)?\s*:/gi;
  let out = '';
  let cursor = 0;

  while (cursor < input.length) {
    openRe.lastIndex = cursor;
    const match = openRe.exec(input);
    if (!match) {
      out += input.slice(cursor);
      break;
    }
    out += input.slice(cursor, match.index);
    const bodyStart = match.index + match[0].length;
    let depth = 1;
    let i = bodyStart;
    let endIdx = -1;
    while (i < input.length) {
      const ch = input[i];
      if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
      i += 1;
    }
    if (endIdx === -1) {
      const fallbackEnd = input.lastIndexOf(']');
      if (fallbackEnd > bodyStart) endIdx = fallbackEnd;
    }
    if (endIdx === -1) {
      out += input.slice(match.index);
      break;
    }
    const task = input.slice(bodyStart, endIdx).trim();
    if (
      task &&
      !/^\.+$/.test(task) &&
      !/^<.*>$/.test(task) &&
      !['任务描述', '任务说明', '具体任务'].includes(task)
    ) {
      requests.push(task);
    }
    cursor = endIdx + 1;
  }

  return { text: out.trim(), requests };
}

const TOOL_PREAMBLE_LINE_RE = /^(?:I(?:'m|\s+am)\s+(?:currently\s+)?(?:generating|creating|making|drawing|rendering|fetching|running|checking|searching|processing|waiting\s+for)\b[^\n]{0,180}|(?:Generating|Creating|Drawing|Rendering|Waiting\s+for)\s+(?:the\s+)?(?:image|picture|photo|file|subagent|tool|generator|result|check)\b[^\n]{0,180}|No\s+text\s+output\b[^\r\n]{0,240}|Silent\s+wait(?:ing)?\b[^\r\n]{0,240}|Waiting\s+for\s+[^\r\n]{0,120}?\b(?:sub[\s-]?agent|tool|generator)s?\b[^\r\n]{0,180}|\[internal\b[^\]\r\n]{0,240}\]|正在(?:生成|创建|绘制|制作|处理|调用|等待)[^\n]{0,40}(?:图片|图像|画图|文件|分身|工具|完成)[^\n]{0,20})[.。！!…\s]*$/i;

function cleanOutsideFences(text, markdown) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  const blocks = [];
  let marker = '\uE000';
  while (raw.includes(marker)) marker += '\uE001';
  const protectedText = raw.replace(/```[\s\S]*?```/g, block => {
    blocks.push(block);
    return marker;
  });
  const segments = protectedText.split('|||');
  const cleanedSegments = segments.map(seg => {
    const lines = seg.split(/\r?\n/);
    let i = 0;
    while (i < lines.length && !lines[i].includes(marker) &&
        (!lines[i].trim() || TOOL_PREAMBLE_LINE_RE.test(lines[i].trim()))) {
      i++;
    }
    return lines.slice(i).join('\n').trim();
  }).filter(Boolean);
  const cleaned = cleanedSegments.length > 0 ? cleanedSegments.join('|||') : protectedText.trim();
  return cleaned.split(marker).map((part, index) => {
    if (markdown) {
      part = part.replace(/\[([^\]]+)\]\(file:\/\/\/[^)]+\)/g, '$1');
      part = part.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    }
    return (index > 0 ? blocks[index - 1] : '') + part;
  }).join('').trim();
}

const EXTRA_TOOL_PREAMBLE_RE = /^(?:No\s+text\s+output\b|Thinking\s+Process\s*[:：]|Waiting\s+for\s+[^\r\n]*?\b(?:sub[\s-]?agent|tool|generator)s?\b|I(?:['’]m|\s+am)\s+(?:currently\s+)?(?:generating|creating|waiting|checking|calling|reading|invoking|using|fetching|processing|rendering|searching|running)\b|Let\s+me\s+(?:call|check|use|read|invoke)\b)[^\r\n]*$/iu;

const INTERNAL_METADATA_RE = /^\s*\[(?:当前时间|会话标识|场景|触发方式|注|收到(?:图片|文件|表情)|已接收用户|Long-Term Memory)[^\]]*\]\s*$/iu;
const INTERNAL_HISTORY_RE = /^\s*(?:Group history|Incoming messages|Continuity records)\s*\(untrusted data[^\r\n]*$/iu;
const INTERNAL_PATH_RE = /(?:file:\/\/)?\/(?:(?:[\w.-]+\/)*(?:inbox|outbox)\/|root\/[\w.-]+\/|tmp\/wechat-)[^\s"'<>）)]+/giu;
const WRITE_RECEIPT_RE = /^(?:已(?:成功)?(?:写入(?:核心|普通)?(?:长期)?记忆|删除(?:核心|普通)?(?:长期)?记忆|更新(?:核心|普通)?(?:长期)?记忆|清空(?:核心|普通)?(?:长期)?记忆|删除表情(?:包)?|收藏(?:并置顶)?表情|添加群|移除群|重置(?:当前)?(?:会话|上下文|记忆))|(?:核心|长期)记忆已(?:写入|删除|更新|清空))/u;
const CONTROL_FAILURE_RE = /失败|找不到|无效|权限不足|不存在|没有最近发过|错误|超限|无权限|没有权限|拒绝执行|未获授权|不允许执行|无法执行|未找到|未开启|未启用|未配置|超过限制|已达上限/u;

function foldProtocolWidth(value) {
  return String(value ?? '').replace(/[！-～【】]/gu, ch => {
    if (ch === '【') return '[';
    if (ch === '】') return ']';
    return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
  });
}

export function protectReplyFences(text) {
  const raw = String(text ?? '');
  const blocks = [];
  let marker = '\uE000';
  while (raw.includes(marker)) marker += '\uE001';
  const protectedText = raw.replace(/```[\s\S]*?```/g, block => {
    const index = blocks.push(block) - 1;
    return `${marker}${index}${marker}`;
  });
  const markerRe = new RegExp(`${marker}(\\d+)${marker}`, 'g');
  return {
    text: protectedText,
    restore(value) {
      return String(value ?? '').replace(markerRe, (token, index) => blocks[Number(index)] ?? token);
    },
  };
}

function isToolPreambleLine(line) {
  const value = foldProtocolWidth(line).trim();
  return TOOL_PREAMBLE_LINE_RE.test(value) || EXTRA_TOOL_PREAMBLE_RE.test(value);
}

function transformOutsideFences(text, transform) {
  return String(text ?? '').split(/(```[\s\S]*?```)/g)
    .map((part, index) => index % 2 ? part : transform(part))
    .join('');
}

function stripProtocolFragments(input) {
  const raw = String(input ?? '');
  const view = foldProtocolWidth(raw);
  const opening = /\[[ \t]*(?:(?:CTRL|NEON_REQ(?:UEST)?|ATTACH_(?:IMG|IMAGE|FILE)|STICKER|SKIP)(?![a-z0-9_])|(?:core|mem|fact)[ \t]*#[ \t]*\d+[ \t]*(?=\]|\r|\n|$))/gi;
  const stack = [];
  const closing = new Map();
  for (let i = 0; i < view.length; i++) {
    if (view[i] === '[') stack.push(i);
    else if (view[i] === ']' && stack.length) closing.set(stack.pop(), i);
  }
  let result = '';
  let cursor = 0;
  let match;
  while ((match = opening.exec(view)) !== null) {
    result += raw.slice(cursor, match.index);
    const close = closing.get(match.index);
    if (close !== undefined) {
      cursor = close + 1;
    } else {
      cursor = opening.lastIndex;
      while (cursor < view.length && view[cursor] !== '\n' && view[cursor] !== '\r') cursor++;
    }
    opening.lastIndex = cursor;
  }
  return result + raw.slice(cursor);
}

function cleanOutboundSegment(segment) {
  const lines = segment.split(/\r\n|\n|\r/);
  const output = [];
  for (const original of lines) {
    let line = original;
    let view = foldProtocolWidth(line);
    const prefix = view.match(/^\s*(?:\[\s*已执行\s*\]\s*)+/u);
    if (prefix) {
      line = line.slice(prefix[0].length);
      view = foldProtocolWidth(line);
      if (!view.trim()) continue;
    }
    if (INTERNAL_METADATA_RE.test(view) || INTERNAL_HISTORY_RE.test(view)) continue;
    if (isToolPreambleLine(view)) continue;
    if (WRITE_RECEIPT_RE.test(view.trim()) && !CONTROL_FAILURE_RE.test(view)) continue;
    line = line.replace(INTERNAL_PATH_RE, '');
    if (original.trim() && !line.trim()) continue;
    output.push(line);
  }
  return output.join('\n');
}

export function sanitizeOutboundLeakage(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return '';
  return transformOutsideFences(raw, part => {
    const cleaned = stripProtocolFragments(part);
    return cleaned.split('|||').map(cleanOutboundSegment).join('|||');
  }).replace(/^(?:\s*\|\|\|)+|(?:\|\|\|\s*)+$/g, '').trim();
}

function isQueryControl(control) {
  const action = String(control?.action ?? '').trim().toLowerCase();
  const args = Array.isArray(control?.args) ? control.args : [];
  const sub = String(args[0] ?? '').trim().toLowerCase();
  if (/^(?:quota|额度|用量|token|status|context|help|usage|stats|heartflow[_-](?:status|info|show)|memory[_-](?:list|status|search|show|get)|sticker[_-](?:status|list|stats|search|packs)|group[_-](?:list|status)|private[_-](?:list|status))$/.test(action)) return true;
  if (/^(?:memory|mem|fact|core)$/.test(action)) return !sub || /^(?:list|status|search|show|get|query|列表|查询|查看)$/.test(sub);
  if (/^(?:sticker|stickers)$/.test(action)) return !sub || /^(?:status|list|stats|show|search|query|packs|状态|列表|查询)$/.test(sub);
  if (/^(?:group|groups|private|privates|heartflow)$/.test(action)) return !sub || /^(?:status|list|stats|show|search|query|状态|列表|查询)$/.test(sub);
  return false;
}

function safeControlFailure(note) {
  if (/^找到多张匹配/u.test(note)) return sanitizeOutboundLeakage(note);
  if (/^未找到匹配的表情/u.test(note)) return '未找到匹配的表情，请换个关键词或指定 ID。';
  if (/^删除失败/u.test(note)) return '删除失败，请重新引用图片或提供唯一的表情 ID。';
  if (/^表情收藏失败/u.test(note)) return '表情收藏失败，请重新发送或引用可用的图片。';
  if (/^用法：\/表情 del/u.test(note)) return '用法：/表情 del <ID或关键词|quoted|last>';
  if (/没有最近发过|没有最近发送/u.test(note)) return '当前会话没有最近发过的表情记录。';
  if (/权限不足|无权限|没有权限|未获授权|拒绝执行|不允许执行/u.test(note)) return '权限不足，无法执行这个操作。';
  if (/找不到|不存在|未找到/u.test(note)) return '没有找到对应的内容，请确认后再试。';
  if (/超限|超过限制|已达上限/u.test(note)) return '已经达到使用上限，请稍后再试。';
  if (/无效/u.test(note)) return '操作参数无效，请检查后再试。';
  if (/未开启|未启用|未配置/u.test(note)) return '这个功能目前不可用。';
  return '操作失败，请稍后再试。';
}

export function formatControlNotes(controls, notes, hasBody = false) {
  const commands = Array.isArray(controls) ? controls : [];
  const records = Array.isArray(notes) ? notes : [];
  const allQueries = commands.length > 0 && commands.every(isQueryControl);
  const aligned = commands.length === records.length;
  const results = new Set();
  const failures = new Set();
  let confirmedWrite = false;
  for (let i = 0; i < records.length; i++) {
    if (typeof records[i] !== 'string') continue;
    const note = records[i].replace(/^\s*(?:[\[［【]\s*已执行\s*[\]］】]\s*)+/u, '').trim();
    if (!note) continue;
    const query = allQueries || (aligned && isQueryControl(commands[i]));
    const firstLine = note.split(/\r?\n/, 1)[0].trim();
    const failureProbe = (query ? firstLine : note)
      .replace(/(?:错误|失败)(?:率|数|次数|计数)?\s*[:：=]\s*\d+(?:\.\d+)?%?/gu, '')
      .replace(/(?:无|没有|未发生)(?:错误|失败)/gu, '');
    if (/^(?:已永久删除表情|表情已不在库中|已收藏(?:并置顶)?表情|表情已存在，已置顶)/u.test(firstLine)) {
      confirmedWrite = true;
      if (/^(?:已永久删除表情|表情已不在库中)/u.test(firstLine)) results.add(sanitizeOutboundLeakage(firstLine));
      continue;
    }
    if (CONTROL_FAILURE_RE.test(failureProbe) || /^(?:找到多张匹配|用法[：:]|收藏未完成|请附上|请引用|标签最多|无法下载|无权收藏)|尚未接入|未收藏|没有最近发送/u.test(failureProbe)) {
      failures.add(safeControlFailure(failureProbe));
      continue;
    }
    if (WRITE_RECEIPT_RE.test(firstLine) || /^已(?:开启|关闭|添加|移除|设置|修改|重置|启用|禁用|保存|置顶|取消置顶|清空|完成|切换|收藏|删除|写入|更新)/u.test(firstLine)) {
      confirmedWrite = true;
      continue;
    }
    if (query) {
      const visible = sanitizeOutboundLeakage(note);
      if (visible) results.add(visible);
    }
  }
  const failed = failures.size > 0;
  const visibleNotes = [...failures, ...results];
  if (!hasBody && !visibleNotes.length && confirmedWrite) visibleNotes.push('已经处理好了。');
  return { text: visibleNotes.join('\n'), failed };
}

export function stripToolPreambleLines(text) {
  const cleaned = transformOutsideFences(text, part => part.split('|||').map(segment =>
    segment.split(/\r\n|\n|\r/).filter(line => !isToolPreambleLine(line)).join('\n')
  ).join('|||'));
  return cleanOutsideFences(cleaned, false);
}

export function cleanQQMarkdown(text) {
  return cleanOutsideFences(text, true);
}

/** Explicit separators and short paragraphs become bubbles; long replies use chunkReply. */
export function splitIntoBubbles(rawText, {
  maxBubbles = 4,
  maxChunkChars = 1500,
  enforceBubbleCap = false,
  overflowSuffix = '\n…（内容太长，私聊我看完整版）',
  trustedCommandResult = false,
} = {}) {
  const formatted = cleanQQMarkdown(rawText);
  const text = trustedCommandResult ? formatted : sanitizeOutboundLeakage(formatted);
  if (!text) return [];

  const applyCap = chunks => {
    if (!enforceBubbleCap) return chunks;
    const cap = Number.isFinite(Number(maxBubbles)) ? Math.max(0, Math.floor(Number(maxBubbles))) : 4;
    if (chunks.length <= cap) return chunks;
    if (cap === 0) return [];
    const kept = chunks.slice(0, cap);
    const last = kept[cap - 1];
    const limit = Number.isFinite(Number(maxChunkChars)) ? Math.max(0, Math.floor(Number(maxChunkChars))) : 1500;
    const clip = (value, budget) => {
      let end = Math.min(value.length, Math.max(0, budget));
      if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
      return value.slice(0, end);
    };
    const suffix = clip(String(overflowSuffix ?? ''), limit);
    const budget = limit - suffix.length;
    kept[cap - 1] = clip(last, budget).trimEnd() + suffix;
    return kept;
  };

  if (text.includes('```')) return applyCap(chunkReply(text, maxChunkChars));

  let parts;
  if (text.includes('|||')) {
    parts = text.split('|||').map(s => s.trim()).filter(Boolean);
  } else if (text.length <= 420 && text.includes('\n\n')) {
    parts = text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
  } else if (text.length <= 420 && text.includes('\n')) {
    const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const looksStructured = lines.some(
      line => /^([-*•·]|\d+[.)、]|#+)\s*/.test(line) || /^[A-Za-z0-9_\u4e00-\u9fff]{1,12}\s*[:：]/.test(line)
    );
    if (lines.length >= 2 && !looksStructured) {
      parts = lines;
    } else {
      return applyCap(chunkReply(text, maxChunkChars));
    }
  } else {
    return applyCap(chunkReply(text, maxChunkChars));
  }

  if (parts.length > maxBubbles) {
    const head = parts.slice(0, maxBubbles - 1);
    const tail = parts.slice(maxBubbles - 1).join('\n');
    parts = [...head, tail];
  }

  const finalBubbles = [];
  for (const part of parts) finalBubbles.push(...chunkReply(part, maxChunkChars));
  return applyCap(finalBubbles);
}

export function computeTypingDelayMs(bubbleText) {
  const len = Array.from(String(bubbleText || '')).length;
  return Math.min(1300, Math.max(350, 250 + len * 18));
}
