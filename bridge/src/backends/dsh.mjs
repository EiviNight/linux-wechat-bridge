import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chatMessages } from './messages.mjs';

const helper = fileURLToPath(new URL('./dsh.py', import.meta.url));

export function configure({ string, endpoint }) {
  const python = string('DSH_PYTHON');
  const apiKey = string('DSH_API_KEY');
  const model = string('DSH_MODEL', 'deepseek-flash');
  if (!python.startsWith('/') || !apiKey || !model) throw new Error('Set absolute DSH_PYTHON, DSH_API_KEY and DSH_MODEL');
  const baseUrl = endpoint(string('DSH_BASE_URL') || 'https://api.deepseek.com', 'DSH_BASE_URL');
  return { model, dsh: { python, apiKey, baseUrl } };
}

function invoke(child, input, signal, killGroup) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        try { killGroup(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    child.on('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    child.stdout.on('data', part => {
      size += part.length;
      if (size > 2 * 1024 * 1024) stop();
      else chunks.push(part);
    });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(signal.reason);
      if (!failed && code === 0) {
        try {
          const response = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof response.text === 'string' && response.text.trim()) return resolve({ text: response.text.trim() });
        } catch { /* Never forward runtime diagnostics. */ }
      }
      reject(new Error('DeepSeek Harness failed or returned no text'));
    });
    if (signal.aborted) stop();
    else child.stdin.end(JSON.stringify(input));
  });
}

export function create(config, { spawnImpl = spawn, killGroup = process.kill }) {
  return async turn => {
    if (process.platform !== 'linux' && spawnImpl === spawn) throw new Error('DSH requires Linux');
    const root = path.dirname(path.resolve(config.sessionStorePath));
    await mkdir(root, { recursive: true, mode: 0o700 });
    const cwd = await mkdtemp(path.join(root, '.dsh-'));
    try {
      turn.signal.throwIfAborted();
      const child = spawnImpl(config.dsh.python, ['-I', '-B', '-X', 'utf8', helper], {
        cwd, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, LANG: 'C.UTF-8' },
      });
      return await invoke(child, { apiKey: config.dsh.apiKey, baseUrl: config.dsh.baseUrl, model: config.model,
        messages: chatMessages(turn, config) }, turn.signal, killGroup);
    } finally {
      await rm(cwd, { recursive: true, force: true, maxRetries: 2 });
    }
  };
}
