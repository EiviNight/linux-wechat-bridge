import path from 'node:path';
import { AgyStreamPool } from '../agy-stream.mjs';
import { GeminiQuiet } from '../gemini-quiet.mjs';

export const DEFAULT_MODEL = 'gemini-helium-medium';

export function configure({ string, boolean, number, split, toolsEnabled, envName }) {
  const config = { modelEnv: 'AGY_MODEL' };
  const fields = {
    agySshHost: '', agySshUser: '', agySshKey: '', agySshKnownHosts: '', agyBin: 'agy',
    agyRemoteCwd: '', agyModel: DEFAULT_MODEL, agySettings: '', agyAdminSettings: '',
    agyServiceDir: '', adminQqId: '',
  };
  for (const [key, fallback] of Object.entries(fields)) config[key] = string(envName(key), fallback);
  config.agySshPort = number('AGY_SSH_PORT', 22, 1, 65535);
  config.agyFallbackModels = [...new Set(split(string('AGY_FALLBACK_MODELS', 'gemini-4-carbon-medium,gemini-4-neon-low,gemini-4-hydrogen-medium')))];
  if (!/^[\w][\w.:-]*$/u.test(config.agySshHost) || !/^[\w][\w.-]*$/u.test(config.agySshUser) ||
      !config.agyRemoteCwd.startsWith('/') || !/^[\w./-]+$/u.test(config.agyBin) || !config.agyModel) {
    throw new Error('Check AGY_SSH_HOST, AGY_SSH_USER, AGY_REMOTE_CWD, AGY_BIN and AGY_MODEL');
  }
  if (config.agyServiceDir && !/^\/[\w./-]+$/u.test(config.agyServiceDir)) throw new Error('Invalid AGY_SERVICE_DIR');
  if (config.adminQqId && !/^\d{1,20}$/u.test(config.adminQqId)) throw new Error('Invalid ADMIN_QQ_ID');
  config.remoteEnabled = toolsEnabled && Boolean(config.agyServiceDir);
  config.agyAdminOps = toolsEnabled && boolean('AGY_ADMIN_OPS', false);
  config.agyMedia = boolean('AGY_ENABLE_MEDIA', false);
  config.quietEnv = {
    WECHAT_GEMINI_QUIET_ENABLED: string('WECHAT_GEMINI_QUIET_ENABLED'),
    WECHAT_GEMINI_RELAY_ENABLED: config.remoteEnabled ? string('WECHAT_GEMINI_RELAY_ENABLED') : '',
  };
  return { ...config, model: config.agyModel };
}

export function initialize(config) {
  const sshConfig = {
    host: config.agySshHost,
    user: config.agySshUser,
    port: config.agySshPort,
    identityFile: config.agySshKey,
    knownHostsFile: config.agySshKnownHosts,
    remoteCwd: config.agyRemoteCwd,
    agyBin: config.agyBin, settings: config.agySettings, adminSettings: config.agyAdminSettings,
    serviceDir: config.agyServiceDir, adminQqId: config.agyAdminOps ? config.adminQqId : '',
  };
  const quiet = new GeminiQuiet({
    ssh: sshConfig, env: config.quietEnv,
    statePath: path.join(path.dirname(config.sessionStorePath), 'wx-gemini-quiet.json'),
  });
  const agyPool = new AgyStreamPool(sshConfig, {
    quiet: quiet.monitoring ? quiet : undefined,
    maxWorkers: Math.max(2, config.maxConcurrency),
    idleTtlMs: 30 * 60_000,
    log: (lvl, msg, extra) => console.error(`[wechat-agy][${lvl}] ${msg}`, extra ? JSON.stringify(extra) : ''),
  });
  return { sshConfig, quiet, agyPool };
}

export function create(config, { pool }) {
  if (!pool) throw new Error('AGY worker pool required');
  return async turn => {
    turn.signal?.throwIfAborted();
    const { sessionKey, turnActor, signal, buildFreshPrompt, invalidateResume, relayTurn } = turn;
    const res = await pool.sendTurn({
      sessionKey, turnActor, signal, buildFreshPrompt, invalidateResume, relayTurn,
      model: turn.model || config.model, prompt: turn.prompt,
      conversationId: turn.isFreshWindow ? undefined : turn.sessionId || undefined,
      timeoutMs: turn.timeoutMs || config.modelTimeoutMs,
      allowAdminOps: config.agyAdminOps === true && turn.allowAdminOps === true,
    });
    return {
      text: res.response, sessionId: res.conversationId, contextTokens: res.inputTokens,
      reset: res.reset === true, usage: { totalTokens: res.totalTokens, inputTokens: res.inputTokens },
    };
  };
}
