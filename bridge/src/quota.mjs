const QUOTA_WINDOWS = new Map([
  ['', 'default'], ['default', 'default'], ['默认', 'default'],
  ['today', 'today'], ['今日', 'today'], ['今天', 'today'],
  ['24h', '24h'], ['24小时', '24h'],
  ['7d', '7d'], ['7天', '7d'], ['一周', '7d'], ['week', '7d'],
  ['all', 'all'], ['全部', 'all'], ['总计', 'all'],
]);
const QUOTA_USAGE = '用法：/quota [默认|today|24h|7d|all]（别名 /额度、/用量、/token；支持今日、今天、24小时、7天、一周、week、全部、总计）';

// Keep the platform-specific transport and timeout semantics in commands.mjs.
export async function queryQuota(rawWindow, includeCodex, run, killedIsTimeout = false) {
  if (typeof rawWindow !== 'string') return QUOTA_USAGE;
  const windowName = QUOTA_WINDOWS.get(rawWindow.trim().toLowerCase());
  if (!windowName) return QUOTA_USAGE;
  const args = ['--window', windowName];
  if (includeCodex) args.push('--include-codex');
  try {
    const result = await run(args, windowName === 'all' ? 120_000 : 60_000);
    return result ? Array.from(result).slice(0, 750).join('') : '额度查询失败：远程统计脚本未返回数据。';
  } catch (error) {
    if ((killedIsTimeout && error?.killed) || error?.code === 'ETIMEDOUT') return '额度查询超时，请稍后重试。';
    return '额度查询失败，请检查 SSH 连接及远程 agy_stats.py 部署。';
  }
}
