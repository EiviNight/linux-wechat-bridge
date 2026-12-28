// Linux only. Pass a fixed subset to the driver, never evaluate .env as shell.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadEnvFile } from './bridge/src/config.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const desktop = ['PATH','HOME','DISPLAY','XAUTHORITY','XDG_RUNTIME_DIR','LANG','LC_ALL','TMPDIR','TESSDATA_PREFIX'];
const keys = [
  'BRIDGE_TOKEN','BRIDGE_PORT','DRIVER_PORT','DRIVER_STATE','DB_DIR','SELF_WXID','SELF_NAMES',
  'ENABLE_SEND','DRY_RUN','DRIVER_ALLOWED_CHATS','ALLOWED_MEDIA_DIRS','STAGE_GROUP',
  'CLEAR_INPUT','ALLOW_AVATAR_DOWNLOAD','AUTO_LOAD_VIDEO','VIDEO_HISTORY','VIDEO_NAVIGATE','VIDEO_ALLOW_CLICK',
  'SEND_MAX_PER_WINDOW','SEND_WINDOW_SEC','SEND_MIN_INTERVAL_SEC','SEND_SERVER_ID_GRACE_SEC',
].map(k=>'WECHAT_'+k);

export function driverEnv(path, inherited) {
  const file = Object.create(null), env = {};
  loadEnvFile(path, file);
  for (const key of desktop) if (Object.hasOwn(inherited,key)) env[key]=inherited[key];
  for (const key of keys) {
    const value = inherited[key] ?? file[key];
    if (value !== undefined) env[key] = value;
  }
  // Transfer claims require a separate, manually configured driver.
  if (!/^[!-~]+$/.test(env.WECHAT_BRIDGE_TOKEN || '') || !env.WECHAT_SELF_WXID || !env.WECHAT_DB_DIR)
    throw new Error('请检查 WECHAT_BRIDGE_TOKEN、WECHAT_SELF_WXID、WECHAT_DB_DIR');
  for (const key of ['WECHAT_ENABLE_SEND','WECHAT_AUTO_LOAD_VIDEO','WECHAT_VIDEO_ALLOW_CLICK','WECHAT_VIDEO_HISTORY','WECHAT_VIDEO_NAVIGATE']) {
    if (env[key] !== undefined && !['0','1'].includes(env[key])) throw new Error(key+' 仅接受 0 或 1');
  }
  return env;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'linux') throw new Error('自带驱动需要 Linux');
    const env = driverEnv(resolve(root,process.env.WECHAT_ENV_PATH || '.env'),process.env);
    const child = spawn('python3',['-B','-m','driver.driver_server'], {cwd:root,env,stdio:'inherit',shell:false});
    child.on('error',()=>{ console.error('驱动启动失败，请检查 Python 解释器'); process.exitCode=1; });
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>child.kill(signal));
    child.once('exit',code=>{ process.exitCode=code ?? 1; });
  } catch (error) {
    console.error(error.code ? '无法读取驱动配置' : error.message);
    process.exitCode=1;
  }
}
