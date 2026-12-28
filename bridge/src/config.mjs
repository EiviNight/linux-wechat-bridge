import { readFileSync } from 'node:fs';

import { configureBackend, DEFAULT_MODEL } from './backends.mjs';
export { DEFAULT_MODEL };

const split = value => String(value).split(/[,，\n]/u).map(item => item.trim()).filter(Boolean);
const envName = key => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();

export function loadEnvFile(envPath = '.env', target = process.env) {
  let source;
  try { source = readFileSync(envPath, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  for (const line of source.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u);
    if (!match || Object.hasOwn(target, match[1])) continue;
    let value = match[2];
    if (value.startsWith('"')) {
      const quoted = value.match(/^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/u);
      if (!quoted) throw new Error(`Invalid quoted environment value: ${match[1]}`);
      value = quoted[1].replace(/\\([nrt"\\])/gu, (_, c) => ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' })[c]);
    } else if (value.startsWith("'")) {
      const quoted = value.match(/^'([^']*)'\s*(?:#.*)?$/u);
      if (!quoted) throw new Error(`Invalid quoted environment value: ${match[1]}`);
      value = quoted[1];
    } else {
      value = value.replace(/\s+#.*$/u, '').trim();
    }
    target[match[1]] = value;
  }
}

export function loadConfig(env = process.env) {
  const string = (name, fallback = '') => env[name] === undefined ? fallback : String(env[name]).trim();
  const boolean = (name, fallback) => {
    if (env[name] === undefined) return fallback;
    const value = string(name).toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(value)) return true;
    if (['false', '0', 'no', 'off'].includes(value)) return false;
    throw new Error(`${name} must be a boolean`);
  };
  const number = (name, fallback, min = 0, max = Number.MAX_SAFE_INTEGER, integer = true) => {
    const raw = string(name, String(fallback));
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
      throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}`);
    }
    return value;
  };
  const config = { agyModel: DEFAULT_MODEL, adminQqId: '' };
  // Keep embedded bridges isolated from each other and the ambient process.
  config.videoEnv = Object.freeze(Object.fromEntries([
    'WECHAT_VIDEO_PRELOAD_PRIVATE', 'WECHAT_VIDEO_PRELOAD_GROUP',
    'WECHAT_VIDEO_ALLOW_CLICK', 'WECHAT_AUTO_LOAD_VIDEO',
  ].map(key => [key, env[key]])));
  const strings = {
    wechatDriverUrl: 'http://127.0.0.1:18866', wechatBridgeHost: '127.0.0.1', wechatBridgeToken: '',
    backend: 'mock', systemPrompt: '你是微信聊天助手，请自然、简明地回答。',
    siliconflowApiBase: 'https://api.siliconflow.cn/v1', siliconflowApiKey: '',
    heartflowJudgeModel: 'Qwen/Qwen3-8B', stickerVaultDir: './data/stickers',
    stickerCaptionMode: 'vlm', stickerVlmModel: 'Qwen/Qwen3-VL-8B-Instruct',
    stickerCachePath: './data/wx-sticker-cache.json',
    stickerEmbedModel: 'BAAI/bge-m3', sessionStorePath: './data/wx-sessions.json', marchScript: ''
  };
  for (const [key, fallback] of Object.entries(strings)) config[key] = string(envName(key), fallback);
  if (!/^[\x21-\x7e]+$/u.test(config.wechatBridgeToken)) throw new Error('WECHAT_BRIDGE_TOKEN is required and must be non-empty');
  const loopback = host => ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host);
  const endpoint = (raw, name) => {
    let url;
    try { url = new URL(raw); } catch { throw new Error(name + ' must be an absolute URL'); }
    if (url.username || url.password || /[?#]/u.test(url.href) ||
        !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname)))) {
      throw new Error(name + ' requires HTTPS or loopback HTTP without credentials, query or fragment');
    }
    return url.href.replace(/\/+$/u, '');
  };
  if (config.wechatBridgeHost === '[::1]') config.wechatBridgeHost = '::1';
  if (!loopback(config.wechatBridgeHost)) throw new Error('WECHAT_BRIDGE_HOST must be loopback');
  config.wechatDriverUrl = endpoint(config.wechatDriverUrl, 'WECHAT_DRIVER_URL');
  config.sendEnabled = boolean('WECHAT_ENABLE_SEND', false);
  config.transferEnabled = config.sendEnabled && boolean('WECHAT_ENABLE_TRANSFER', false);
  config.transferSenders = new Set(split(string('WECHAT_TRANSFER_SENDERS')));
  config.transferSenders.delete('*');
  config.toolsEnabled = boolean('WECHAT_ENABLE_TOOLS', false);
  config.backend = config.backend.toLowerCase();
  const authKey = new Map([
    ['openai', 'OPENAI_API_KEY'], ['dsh', 'DSH_API_KEY'],
    ['astrbot', 'ASTRBOT_API_KEY'], ['maibot', 'MAIBOT_SECRET'],
  ]).get(config.backend);
  if ((authKey && string(authKey) === config.wechatBridgeToken) ||
      config.siliconflowApiKey === config.wechatBridgeToken) {
    throw new Error('Use separate bridge and upstream credentials');
  }
  const timeout = config.backend === 'agy' && env.MODEL_TIMEOUT_MS === undefined ? 'AGY_TIMEOUT_MS' : 'MODEL_TIMEOUT_MS';
  config.modelTimeoutMs = number(timeout, 180000, 1, 2147483647);
  Object.assign(config, configureBackend(config.backend, { string, boolean, number, split, endpoint, envName, toolsEnabled: config.toolsEnabled }));
  config.wechatBridgePort = number('WECHAT_BRIDGE_PORT', 18867, 1, 65535);
  config.groupMaxFileMb = number('GROUP_MAX_FILE_MB', 50, 1);
  config.approvedMaxFileMb = number('APPROVED_MAX_FILE_MB', 200, config.groupMaxFileMb);
  const positiveIntegers = {
    maxConcurrency: 3, maxContextTokens: 120000, maxConversationTurns: 160,
    privateMaxBubbles: 3, groupMaxBubbles: 2, maxReplyChunkChars: 1200, recentMessagesLimit: 80,
    contextMaxMessages: 40, contextMaxChars: 6000, heartflowJudgeMinMessages: 2, heartflowJudgeContextCount: 14,
    stickerMaxStolen: 300
  };
  for (const [key, fallback] of Object.entries(positiveIntegers)) config[key] = number(envName(key), fallback, 1);
  const nonnegativeIntegers = {
    sessionIdleResetMin: 1440, debounceMs: 8000, contextMaxAgeMin: 180,
    groupReplyCooldownSec: 15, groupMaxRepliesPerHour: 30, heartflowMinIntervalSec: 25,
    heartflowJudgeCooldownSec: 20, heartflowActiveWindowSec: 60, heartflowMaxPerHour: 20,
    heartflowDensityWindowSec: 900, heartflowDensityMaxReplies: 6,
    stickerCooldownSec: 25
  };
  for (const [key, fallback] of Object.entries(nonnegativeIntegers)) config[key] = number(envName(key), fallback);
  if (env.HEARTFLOW_MIN_INTERVAL_SEC == null && env.HEARTFLOW_MIN_REPLY_INTERVAL_SEC != null) {
    config.heartflowMinIntervalSec = number('HEARTFLOW_MIN_REPLY_INTERVAL_SEC', 25);
  }
  if (env.HEARTFLOW_MAX_PER_HOUR == null && env.HEARTFLOW_MAX_PROACTIVE_PER_HOUR != null) {
    config.heartflowMaxPerHour = number('HEARTFLOW_MAX_PROACTIVE_PER_HOUR', 20);
  }
  config.heartflowMaxPer20Min = number('HEARTFLOW_MAX_PER_20MIN', 0);
  const fractions = {
    heartflowThreshold: 0.72, heartflowWakeInterjectThreshold: 0.74,
    heartflowDensitySoftLimitRatio: 0.60,
    heartflowEnergyDecay: 0.15,
    heartflowEnergyRecoveryPer5Min: 0.03, heartflowMinEnergy: 0.20, stickerMinScore: 0.46,
    stickerStealProb: 0.45
  };
  for (const [key, fallback] of Object.entries(fractions)) config[key] = number(envName(key), fallback, 0, 1, false);
  if (env.HEARTFLOW_THRESHOLD == null && env.HEARTFLOW_REPLY_THRESHOLD != null) {
    config.heartflowThreshold = number('HEARTFLOW_REPLY_THRESHOLD', 0.72, 0, 1, false);
  }
  for (const [key, fallback] of Object.entries({ groupReplyLimitEnabled: false, heartflowEnabled: false, stickerVaultEnabled: false, stickerStealEnabled: false })) {
    config[key] = boolean(envName(key), fallback);
  }
  config.adminWxIds = new Set(split(string('WECHAT_ADMIN_WXIDS')));
  config.adminWxIds.delete('*');
  const allowed = value => {
    const values = new Set(split(value));
    const allowAll = values.delete('*');
    return { allowAll, values };
  };
  config.allowedPrivate = allowed(string('WECHAT_ALLOWED_PRIVATE'));
  config.allowedGroups = allowed(string('WECHAT_ALLOWED_GROUPS'));
  config.wakeWords = [...new Set(split(string('WECHAT_SELF_NAMES')).map(word => word.toLowerCase()))];
  return config;
}

export function isAdminWx(config, senderId, isFileHelper = false) {
  if (isFileHelper || senderId === 'filehelper') return isFileHelper === true && config.adminWxIds.has('filehelper');
  return Boolean(senderId) && config.adminWxIds.has(String(senderId));
}

export function isChatAllowed(config, evt) {
  if (!evt) return false;
  const rule = evt.isGroup ? config.allowedGroups : config.allowedPrivate;
  if (!evt.chatId) return false;
  if (!evt.isGroup && evt.senderId && evt.chatId !== 'filehelper' && evt.senderId !== evt.chatId) return false;
  return rule.allowAll || rule.values.has(String(evt.chatId));
}
