# linux-wechat-bridge

在 Linux 上将微信接入 AI。默认仅本地模拟，不发送真实消息。接入微信需另配授权驱动，或为自带驱动提供授权导出数据。

## 一键安装

需要 Bash、Git、Node.js ≥22 和本机浏览器。用普通用户在空目录执行，自测通过后打开终端显示的私密链接。

```sh
(umask 077 && [ "$(id -u)" -gt 0 ] && mkdir linux-wechat-bridge && cd ./linux-wechat-bridge && git clone --depth 1 https://github.com/EiviNight/linux-wechat-bridge . && bash install.sh)
```

## 复制给 AI 安装

```text
请在我的 Linux 电脑上安装 https://github.com/EiviNight/linux-wechat-bridge
自动检查 Bash、Git、Node.js ≥22 和本机浏览器，缺少依赖时告诉我怎么补齐。
用普通用户克隆到新目录，按 INSTALL.md 运行 install.sh，完成离线自测并打开本机中文设置。
不要提权、改系统或覆盖已有安装和配置。私密链接只在本机终端显示，凭据由我在本机输入。
保持模拟、白名单为空、禁止发送。不连接真实微信或外部模型，不自动发消息。
```
