import { createHash, randomUUID } from 'node:crypto';
import { platformText } from './messages.mjs';

export function configure({ endpoint, string, boolean }) {
  const url = endpoint(string('ASTRBOT_BASE_URL', 'http://127.0.0.1:6185'), 'ASTRBOT_BASE_URL');
  const key = string('ASTRBOT_API_KEY');
  const configId = string('ASTRBOT_CONFIG_ID');
  if (!/^[!-~]+$/.test(key) || !configId || !boolean('ASTRBOT_TEXT_ONLY_CONFIRMED', false)) {
    throw new Error('Set ASTRBOT_API_KEY and ASTRBOT_CONFIG_ID and confirm text-only upstream configuration');
  }
  const sessionScope = createHash('sha256').update(JSON.stringify([url, configId])).digest('hex');
  return { model: 'astrbot', sessionScope, detachDuringRun: true,
    includeSummary: boolean('PLATFORM_INCLUDE_SUMMARY', false), astrbot: { url, key, configId } };
}

// ChatService sends one JSON value per SSE event. Commit only after a matching end frame.
export async function readChat(response, sessionId) {
  if (!response.ok || !/^text\/event-stream(?:;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('AstrBot expected SSE, HTTP ' + response.status);
  }
  const decoder = new TextDecoder('utf8', { fatal: true });
  let size = 0, pending = '', text = '', runId;
  let confirmed = false, ended = false;
  function accept(block) {
    const lines = block.split(/\r?\n/).filter(line => line.startsWith('data:'));
    if (!lines.length) return;
    let frame;
    try { frame = JSON.parse(lines.map(line => line.slice(5)).join('\n')); }
    catch { throw new Error('Invalid AstrBot SSE'); }
    if (!frame || ended || frame.type === 'error' || frame.type === 'follow_up_captured' ||
        (frame.session_id != null && frame.session_id !== sessionId)) throw new Error('AstrBot chat rejected');
    if (frame.type === 'session_id') {
      if (confirmed || frame.session_id !== sessionId) throw new Error('Unexpected AstrBot session');
      confirmed = true;
      return;
    }
    if (!confirmed) throw new Error('Missing AstrBot session');
    if (['plain', 'end'].includes(frame.type) && (typeof frame.message_id !== 'string' || !frame.message_id)) {
      throw new Error('Missing AstrBot run');
    }
    if (frame.message_id != null) {
      runId ??= frame.message_id;
      if (runId !== frame.message_id) throw new Error('Mismatched AstrBot run');
    }
    if (frame.type === 'end') ended = true;
    if (frame.type !== 'plain' || ![null, undefined, '', 'plain', 'text', 'normal'].includes(frame.chain_type)) return;
    if (typeof frame.data !== 'string') throw new Error('Invalid AstrBot text');
    text += (text && !frame.streaming ? '\n' : '') + frame.data;
  }
  for await (const chunk of response.body) {
    if ((size += chunk.length) > 2 * 1024 * 1024) throw new Error('AstrBot response too large');
    pending += decoder.decode(chunk, { stream: true });
    const blocks = pending.split(/\r?\n\r?\n/);
    pending = blocks.pop();
    for (const block of blocks) accept(block);
  }
  pending += decoder.decode();
  if (!ended || pending.trim()) throw new Error('Incomplete AstrBot stream');
  if (!text.trim()) throw new Error('AstrBot returned no text');
  return { text: text.trim(), sessionId };
}

export function create(config, { fetchImpl = fetch }) {
  const { url, key, configId } = config.astrbot;
  return async turn => {
    const sessionId = !turn.isFreshWindow && turn.sessionId || randomUUID();
    const owner = createHash('sha256').update(JSON.stringify([turn.sessionKey, sessionId])).digest('hex').slice(0, 24);
    const response = await fetchImpl(url + '/api/v1/chat', {
      method: 'POST', redirect: 'error', signal: turn.signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ username: 'wx_' + owner, session_id: sessionId, config_id: configId,
        message: platformText(turn, config), flags: { enable_streaming: true, enable_inline_genui: false, enable_reasoning: false } }),
    });
    return readChat(response, sessionId);
  };
}
