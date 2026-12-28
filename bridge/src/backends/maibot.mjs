import { createConnection } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { platformText } from './messages.mjs';

export function configure({ string, boolean }) {
  const secret = string('MAIBOT_SECRET');
  const socket = string('MAIBOT_SOCKET', 'wechat-bridge-mai');
  if (!/^[!-~]{32,128}$/.test(secret) || !/^[\w.-]{1,80}$/.test(socket) ||
      !boolean('MAIBOT_TEXT_ONLY_CONFIRMED', false)) {
    throw new Error('Check MAIBOT_SOCKET, MAIBOT_SECRET and confirm text-only upstream configuration');
  }
  return { model: 'maibot', includeSummary: boolean('PLATFORM_INCLUDE_SUMMARY', false), maibot: { secret, socket } };
}

// One Linux abstract Unix socket per turn. Authenticate the plugin BEFORE disclosing text.
export function create(config, { connect = createConnection }) {
  const { socket, secret } = config.maibot;
  const mac = value => createHmac('sha256', secret).update(value).digest('hex');
  return async turn => {
    if (process.platform !== 'linux' && connect === createConnection) throw new Error('MaiBot requires Linux');
    const id = randomBytes(16).toString('hex');
    const payload = JSON.stringify({ id, group: turn.sessionKey.startsWith('wx_group:'), text: platformText(turn, config) });
    if (Buffer.byteLength(payload) > 256 * 1024) throw new Error('MaiBot message too large');
    const stream = connect({ path: '\0' + socket, signal: turn.signal });
    let ready = false, line = '';
    try {
      stream.setEncoding('utf8');
      stream.write(id + '\n');
      for await (const chunk of stream) {
        line += chunk;
        if (line.length > 512 * 1024) throw new Error('MaiBot response too large');
        if (!line.includes('\n')) continue;
        if (!line.endsWith('\n') || line.indexOf('\n') !== line.length - 1) throw new Error('Invalid MaiBot framing');
        const value = line.slice(0, -1);
        line = '';
        if (!ready) {
          const [challenge, proof] = value.split(' ');
          if (!/^[a-f0-9]{32}$/.test(challenge) || !/^[a-f0-9]{64}$/.test(proof) ||
              !timingSafeEqual(Buffer.from(proof), Buffer.from(mac('server:' + id + ':' + challenge)))) {
            throw new Error('MaiBot authentication failed');
          }
          ready = true;
          stream.write(mac('client:' + challenge + ':' + payload) + ' ' + payload + '\n');
          continue;
        }
        let result;
        try { result = JSON.parse(value); } catch { throw new Error('Invalid MaiBot response'); }
        if (result?.id !== id || typeof result.text !== 'string' || !result.text.trim() ||
            Array.from(result.text).length > 64000) {
          throw new Error('Missing or mismatched MaiBot reply');
        }
        return { text: result.text.trim() };
      }
      throw new Error('MaiBot disconnected');
    } finally { stream.destroy(); }
  };
}
