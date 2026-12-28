import net from 'node:net';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

function isPrivateOrLocalIp(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) {
      ip = tail;
    } else {
      const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      }
    }
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/i.test(ip)) return true;
    return false;
  }
  return true;
}

const forbiddenPorts = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

async function assertSafeMediaUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid media URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported media URL protocol: ${parsed.protocol}`);
  }
  // Preserve Fetch's forbidden-port and userinfo restrictions.
  if (parsed.username || parsed.password || parsed.port === '0' || forbiddenPorts.has(Number(parsed.port))) {
    throw new Error('Blocked media URL credentials or port');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local')) {
    throw new Error(`Blocked local media URL host: ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrLocalIp(host)) throw new Error(`Blocked private/local media IP: ${host}`);
    return { parsed };
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length) throw new Error(`Unresolvable media host: ${host}`);
  for (const rec of records) {
    if (isPrivateOrLocalIp(rec.address)) {
      throw new Error(`Blocked media host resolving to private IP: ${host}`);
    }
  }
  // Connect only to the addresses just checked. Keep the original hostname
  // for TLS verification, SNI and the HTTP Host header on every redirect.
  const lookup = (_, options, callback) => {
    if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  };
  return { parsed, lookup };
}

export async function openSafeMediaResponse(url, maxRedirects = 3, timeoutMs = 45_000) {
  let current = await assertSafeMediaUrl(url);
  let resp;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const transport = current.parsed.protocol === 'https:' ? https : http;
    resp = await new Promise((resolve, reject) => {
      const request = transport.get(current.parsed, {
        agent: false, lookup: current.lookup, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Accept-Encoding': 'identity' },
      }, incoming => {
        const status = incoming.statusCode;
        const headers = { get: key => incoming.headers[key.toLowerCase()] ?? null };
        const encoding = headers.get('content-encoding')?.toLowerCase();
        const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress()
          : encoding === 'deflate' ? createInflate() : null;
        // pipeline propagates decoder errors and downstream cancellation to
        // both ends. The Web stream reports read failures to the size limiter.
        const stream = decoder ? pipeline(incoming, decoder, () => {}) : incoming;
        resolve({ status, ok: status >= 200 && status < 300, headers, body: Readable.toWeb(stream) });
      });
      request.once('error', reject);
    });
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      const loc = resp.headers.get('location');
      await resp.body?.cancel?.().catch(() => {});
      if (hop === maxRedirects) throw new Error('Too many redirects fetching media');
      current = await assertSafeMediaUrl(new URL(loc, current.parsed).toString());
      continue;
    }
    break;
  }
  if (!resp || !resp.ok) {
    await resp?.body?.cancel?.().catch(() => {});
    throw new Error(`HTTP ${resp?.status ?? 'ERR'} fetching media`);
  }
  return resp;
}
