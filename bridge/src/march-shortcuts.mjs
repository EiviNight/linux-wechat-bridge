import fs from 'node:fs';
import childProcess from 'node:child_process';

const actions = { 进度: 'status', 状态: 'status', 战报: 'report', 帮助: 'help', 停止: 'stop' };

export function marchShortcut(text) {
  if (/^\/march7th[ \t]*(?:进度|状态)$/iu.test(text.trim())) return 'status';
  const match = /^\/(?:m7a?|三月七)[ \t]*(状态|进度|战报|帮助|停止)?$/iu.exec(text.trim());
  return match ? actions[match[1]] ?? 'help' : null;
}

export function runMarchShortcut(action, script) {
  if (!script || !Object.values(actions).includes(action) || !fs.existsSync(script)) return null;
  return new Promise(resolve => {
    const child = childProcess.execFile('python3', [script], {
      timeout: 28000, maxBuffer: 16384, encoding: 'utf8',
    }, (error, stdout) => resolve(error || !stdout.trim()
      ? '三月七未返回可靠结果，请先查状态。' : stdout.trim()));
    child.stdin.on('error', () => {}); // The process can exit before reading stdin.
    child.stdin.end(JSON.stringify({ action }));
  });
}
