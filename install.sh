#!/usr/bin/env bash
set -euo pipefail
umask 077

stop() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $OSTYPE == linux* && $EUID != 0 ]] || stop '请在 Linux 上用普通用户运行，不要使用 sudo。'
[[ $# == 0 || ( $# == 1 && $1 == --check ) ]] || stop '用法：bash install.sh [--check]'
unset CDPATH
cd -P -- "$(dirname -- "$0")"
[[ ! -e .env && ! -L .env ]] || stop '已有 .env，已停止安装并保留原配置。请参阅 INSTALL.md。'

runtime=(env -i "PATH=$PATH" node)
command -v node >/dev/null && "${runtime[@]}" -e '
  if (process.platform !== "linux" || parseInt(process.versions.node, 10) < 22) process.exit(1)
' || stop '请先准备 Linux 版 Node.js 22 或更高版本，推荐 24。'
"${runtime[@]}" -e '
  const dir = require("node:fs").statSync(".")
  if (dir.uid !== process.getuid() || (dir.mode & 0o022)) process.exit(1)
' || stop '请使用本人所有、组和其他用户不可写的 Linux 原生目录。'

printf '%s\n' '正在离线验证模拟收发和中文设置…'
"${runtime[@]}" demo.mjs
"${runtime[@]}" --test --test-reporter=dot settings/settings.test.mjs
printf '%s\n' '离线自测通过。未连接真实微信，未写入配置。'
if (( $# == 1 )); then exit 0; fi

printf '%s\n' '请用本机浏览器打开下方私密链接，首次设置请保留模拟、空名单和禁发。'
exec "${runtime[@]}" settings/server.mjs
