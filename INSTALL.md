# linux-wechat-bridge

把微信驱动、会话处理和模型接入分开。可以用一条模拟消息检查整条回复链路，也可以保留已有 HTTP 驱动，只替换对话后端。适合想在本机审查消息如何筛选、组装和投递的开发者。

默认使用本地 mock，私聊、群聊、管理员和付款人名单均为空。发送、收款、内部工具、SSH 任务和主动插话均未开启。使用真实数据前请阅读 [安全说明](SECURITY.md)。

[本机中文设置](settings/README.md) · [微信与 QQ 功能对照](FEATURES.md) · [视频预加载](VIDEO_PRELOAD.md) · [配置样例](.env.example) · [Linux 入门、三项适配与新增模块](ADAPTERS.md) · [离线验证](#离线验证)

## Linux 本地安装

用普通用户在自己的 Linux 原生目录执行[首页安装命令](README.md#一键安装)。需要 Bash、Git、Node.js ≥22（推荐 24）和本机浏览器。只有克隆需要联网。命令先创建独立的 `linux-wechat-bridge` 目录，同名路径已存在就停止。若已取得全新的源码或解压包，直接在项目根目录运行 `bash install.sh`。

项目在当前目录直接运行，无需安装 npm 包、系统服务或桌面驱动。脚本遇到已有 `.env` 会停止。它先离线验证模拟收发和设置功能，通过后在前台启动中文设置。请在自己的终端查看私密链接，按[设置说明](#打开中文设置中心)操作。仅需验证时用 `bash install.sh --check`。缺少依赖时请先准备好再在项目内重试。

演示不连接微信。真实接入需要[已获授权的独立驱动](#http-驱动协议)，或为[自带驱动](#可选-linux-桌面驱动)提供兼容的授权导出数据。请由本人在本机输入凭据，先保持模拟、空名单和禁发。

## 一分钟试跑

在项目根目录使用 Node.js ≥22，推荐 24。演示无需 npm 安装、Python、微信、模型账号或配置文件。

```sh
node demo.mjs
```

演示创建两个随机的 IPv4 回环端口、一次性令牌和项目内临时目录。它用正式桥接入口处理模拟事件，等待队列排空，核对模拟驱动收到的会话和正文，然后关闭服务、清理目录并退出。它不会加载项目 `.env`、调用桌面或访问外部服务。日志中应能看到以下内容。

```text
模拟驱动 → /inbound   你好，微信桥！
已接收 → 会话队列 → mock
/send → 模拟驱动      本地模拟回复：你好，微信桥！
演示通过，收到 1 条模拟回复，临时目录已清理。
```

## 打开中文设置中心

```sh
node settings/server.mjs
```

在同机浏览器打开终端打印的完整私密链接。无需先启动桥或宿主。页面只监听随机回环端口，提供连接、驱动、发送、会话名单、群聊限制、视频和模型七个分区。第一次保存创建根目录 `.env`。旧文件先原样备份，密钥仅显示是否设置。用完 Ctrl+C 停止设置服务。[保存、备份与权限说明](settings/README.md)

这是独立本机页面。麦麦插件清单和配置样例提供启动提示，插件自身仍在宿主配置。AstrBot 使用 OpenAPI，DSH 使用 SDK，AGY 使用 SSH，均无需在宿主里安装此页面。也可在 `bridge/` 内运行 `npm run settings`。

## 从演示到常驻服务

1. 在「连接设置」填入独立的高强度随机共享令牌，两端一致。推荐首次保留 `mock`、空名单、禁发和驱动模拟。已有配置请直接读取，手工配置可参考[样例](.env.example)。仅向必须的进程提供凭据。
2. 在「模型后端」选择下表中的连接。确认上游工具、数据去向和留存限制后，再填写允许的精确会话 ID。禁发仍可能产生模型请求。
3. 保存后重启相关进程。根目录执行 `node start.mjs`，默认监听 `127.0.0.1:18867`。使用独立 HTTP 驱动时按[协议](#http-驱动协议)配置。自带 Linux 驱动按[下文](#可选-linux-桌面驱动)准备好环境后，另开终端运行 `node start-driver.mjs`。设置页不会启动这些进程。
4. 两个启动器都读取根目录 `.env`，支持 `WECHAT_ENV_PATH`，进程环境优先。设置页固定编辑根目录文件。直接运行 Python 模块只读进程环境。不要用 shell 执行配置。收款权限、内部工具、管理员和远端程序不在页面授权范围。使用前先读[安全说明](SECURITY.md)。

### 视频和本地查询

- 默认自动检查已授权私聊和群聊的新原生视频，无需 @，不追加回复或模型请求。驱动桌面加载默认关。首次检查建议设 `WECHAT_VIDEO_ALLOW_CLICK=0`。将 `WECHAT_VIDEO_PRELOAD_GROUP=0` 可单独关闭群聊预加载。随附 X11 导航默认关，仅允许在专用桌面显式开启。详见[六个开关](settings/README.md#视频设置)。
- 私聊发 `/本地帮助`，群内需直接 @。可用 `/我的统计 今天`，引用原消息后用 `/引用信息` 或 `/转发概览`。桥接管理员可在群内查 `/统计`、`/群策略`，在私聊查 `/private list` 或 `/private check <ID>`。这些查询不调用模型，回送仍受发送开关限制。

### 配置速查

| 参数 | 默认值与用途 |
| --- | --- |
| `WECHAT_ALLOWED_PRIVATE`、`WECHAT_ALLOWED_GROUPS` | 空即拒绝。用逗号分隔精确 ID，群 ID 带 `@chatroom`。`*` 表示接受全部同类会话，请谨慎使用 |
| `WECHAT_ADMIN_WXIDS` | 空。管理员仍须通过会话名单，昵称和引用不授予权限。文件助手需独立授权 |
| `WECHAT_SELF_NAMES` | 空。用于群内唤醒与提及识别，推荐驱动同时提供可靠的 `isAtSelf` |
| `WECHAT_DRIVER_URL` | `http://127.0.0.1:18866`。远端驱动要求 HTTPS，不能在 URL 中带凭据、查询或片段 |
| `DEBOUNCE_MS`、`MAX_CONCURRENCY` | 同一会话默认合并 8 秒内的连续消息，跨会话最多并发 3 个任务 |
| `CONTEXT_MAX_MESSAGES`、`CONTEXT_MAX_CHARS` | 默认 40 条、6000 字符，约束历史上下文，当前输入单独计入 |
| `GROUP_REPLY_COOLDOWN_SEC`、`GROUP_MAX_REPLIES_PER_HOUR` | 仅开启 `GROUP_REPLY_LIMIT_ENABLED=1` 时按群限制普通模型处理，默认间隔 15 秒、每小时 30 轮，0 表示该项不限。主动插话另有密度限制 |
| `MAX_REPLY_CHUNK_CHARS`、`PRIVATE_MAX_BUBBLES`、`GROUP_MAX_BUBBLES` | 默认每段 1200 字符，私聊 3 段。群每段至多 240 字符，默认 2 段，直接应答可调至 8 段。超出总预算以省略号结尾 |
| `SESSION_STORE_PATH` | 默认 `./data/wx-sessions.json`。会话归档、群黑名单等也使用所在目录 |
| `MODEL_TIMEOUT_MS`、`SYSTEM_PROMPT` | 默认 180000 毫秒，预置中性中文助手提示 |
| `HEARTFLOW_ENABLED`、`STICKER_VAULT_ENABLED`、`STICKER_STEAL_ENABLED` | 主动判断、表情库、自动收集分别开启。使用前核对数据外发和素材授权 |

完整校验规则见 [config.mjs](bridge/src/config.mjs)。常用管理指令有 `/help`、`/status`、`/reset`、`/group`、`/dryrun`、`/表情`，可用范围受身份、会话及功能开关限制。配置持久化指令可能改写当前配置文件，进程环境中的同名值下次启动仍优先。

## 选择对话后端

六个[独立注册模块](bridge/src/backends/registry.mjs)共用[对话接口](bridge/src/backends.mjs)、[会话队列](bridge/src/queue.mjs)和[主处理流程](bridge/src/index.mjs)。一个进程选择一个 `BACKEND`，切换配置后重启。`mock` 将文本加上“本地模拟回复”前缀，方便验证路由。常驻服务的 mock 也受发送开关控制。

| BACKEND | 连接方式 | 验证边界 |
| --- | --- | --- |
| [mock](demo.mjs) | 无需模型账号，本地回显 | 回环模拟驱动 |
| [openai](#openai-兼容-http) | Chat Completions，基础地址、模型、可选密钥 | 模拟 HTTP |
| [agy](#antigravity--agy) | 已核验的 SSH 主机、工作区和远端程序 | 模拟接入，未连远端 |
| [dsh](ADAPTERS.md#deepseek-harness) | Linux DeepSeek Harness 原生 SDK 启动随包 CLI，加载配套插件补丁 | 前版用真实运行时和合成响应 |
| [maibot](ADAPTERS.md#maibot) | 同机 Linux 麦麦双向消息网关插件 | 前版用真实 SDK、套接字和模拟宿主 |
| [astrbot](ADAPTERS.md#astrbot) | 官方 OpenAPI 的 HTTP 流式聊天 | 回环 HTTP/SSE 契约，未运行完整宿主 |

后两项由平台自己选择模型。无需自建转发服务。它们可接收合成消息并把文本交回原路由，默认拒绝发送。切换前核对[平台配置、版本与数据流](ADAPTERS.md)。

### OpenAI 兼容 HTTP

以下是本机已有兼容服务的配置示意。按服务实际端口和模型标识替换，若服务要求认证，单独设置 `OPENAI_API_KEY`。

```dotenv
BACKEND=openai
OPENAI_BASE_URL=http://127.0.0.1:8000/v1
OPENAI_MODEL=your-model
OPENAI_API_KEY=
```

桥接器在基础地址后追加 `/chat/completions`，提交 `model`、`messages` 和 `stream=false`。填入密钥时发送 Bearer 认证。外部地址只接受 HTTPS。读取 `choices[0].message.content` 文本，响应体上限 2 MiB，拒绝重定向及工具调用，支持超时和撤回取消。网络或服务错误不会自动重试模型请求。当前适配仅提供文本、引用、有限历史与附件提示，不上传附件，也不提供 Responses API、流式输出或函数调用。

### Antigravity / agy

选择 `BACKEND=agy` 后设置 `AGY_SSH_HOST`、`AGY_SSH_USER`、`AGY_REMOTE_CWD`（远端绝对路径）、`AGY_BIN` 和可用的 `AGY_MODEL`。按需指定 `AGY_SSH_PORT`、`AGY_SSH_KEY`、`AGY_SSH_KNOWN_HOSTS`、`AGY_SETTINGS`。模型名称须以部署端的可用版本为准。`AGY_FALLBACK_MODELS` 仅保留解析，尚未接入自动轮换。

本地需 OpenSSH 客户端，远端需 Python 3 和已由部署者配置、支持双向 `stream-json` 的 agy。使用批处理模式和严格主机验证，请预先核验主机身份。普通会话请求 `--sandbox` 并关闭斜杠命令。支持会话复用、重建、取消和超时。请在远端另行限制文件、网络和工具权限。

- `AGY_ENABLE_MEDIA=1` 开启按会话划分的 inbox/outbox 附件传输。视频预览需 FFmpeg、ffprobe。核对远端留存规则与本地驱动的媒体目录权限。
- `WECHAT_ENABLE_TOOLS=1` 开放内部工具入口。额外设置 `AGY_SERVICE_DIR` 才启用旧版远端服务集成。记忆、好感度、任务回执、定时提醒、额度和中继依赖各自的脚本、服务与数据目录，仓库未包含这些部署资源。基础对话可保持目录为空。
- `AGY_ADMIN_OPS=1` 还要求工具开关与本轮管理员授权，可能取消普通工作进程的沙箱限制。请保留关闭，直至独立审计完远端设置。原有跨平台 ID、脚本路径和管理配置均由部署者提供。

## 消息链路和能力边界

```text
授权导出 → Python 驱动 ─┐
独立 HTTP 驱动 ─────────┴→ POST /inbound → 认证与会话筛选 → 去重、合并、按会话排队
                                                          ↓
模拟或已授权驱动 ← POST /send ← 投递检查、分段 ← mock / openai / agy / dsh / maibot / astrbot
```

| 能力 | 范围 |
| --- | --- |
| 群聊、私聊、@、引用和撤回 | 处理提及、引用关系及撤回事件，清理相关上下文和待处理任务。无法收回已送达的回复或已提交给外部服务的内容 |
| 拍一拍与群管 | 校验拍一拍双方并限制频率。保留群白名单、群成员屏蔽和管理指令，作用于桥接器内的处理策略 |
| 图片、文件、视频、表情 | 驱动按会话和消息 ID 定位已有资源。保留引用回查、缩略图与视频预览、表情收藏和发送。真实投递取决于驱动能力，普通文本后端不会看图 |
| 上下文和任务 | 保留本地历史、去重、滚动摘要、会话切换和撤回过滤。主动判断、视觉标注和摘要可能使用 `SILICONFLOW_API_KEY` 对应的服务。定时与远端任务需额外部署 |
| 转账事件 | 默认忽略。仅保留授权接收已有入账转账的流程，无对外付款入口。详见安全说明 |

## HTTP 驱动协议

双向请求都带 `Authorization: Bearer <共享令牌>`，JSON 使用 UTF-8，健康检查也需要认证。驱动必须可靠核实会话、发送者、自身 ID 和事件类型，桥接器信任通过认证的驱动。大整数消息 ID 用字符串传递，时间戳用毫秒。

驱动向桥接器 `POST /inbound` 提交的私聊示例仅含虚构数据。

```json
{
  "chatId": "demo", "chatName": "演示用户", "isGroup": false,
  "senderId": "demo", "selfId": "bot", "messageId": "demo-1",
  "serverId": "101", "text": "你好，微信桥！"
}
```

群聊使用群 ID 作为 `chatId`，实际成员 ID 作为 `senderId`。按需提供 `timestamp`、`isSelf`、`isAtSelf`、`mentions`、`quotedServerId`、`quotedText`、`attachments`、`pat` 或撤回事件。扩展字段以 [驱动解析器](driver/db_reader.py) 和 [入站处理](bridge/src/index.mjs) 为准。请求体上限 256 KiB，正文上限 64000 个 JS 字符单元。

- `202 {"ok":true,"accepted":true}` 表示受理，投递结果另计。名单外事件附带 `ignored:true`，便于驱动推进游标。格式错误、认证失败、超限、繁忙分别返回 400、401、413、503。
- 桥接器提供 `GET /health`。`POST /internal/tool` 默认返回 403，开启后仍检查会话权限。
- 驱动应提供以下接口。基础文本驱动至少实现 `/send` 并能主动上报事件，扩展操作需要对应路由。

| 驱动接口 | 约定 |
| --- | --- |
| `GET /health`、`GET /chats` | 状态、会话目录。内容可能含敏感信息 |
| `POST /send` | `chatId`、`chatName`、`isGroup` 及 `text`、`imagePath`、`filePath` 三选一。可选 `asSticker`。成功返回 `{"ok":true}`，可附 `dryRun`、`confirmedInDb`、`serverId`、`localId` |
| `POST /config` | 布尔字段 `dryRun`。启动时禁发的驱动拒绝切换为实发 |
| `POST /media/resolve` | `chatId`、`svrId`、`localId`、`kind`、`filename`、`waitSec`。成功时给出 `localPath`、`filename` 和 `variant` |
| `POST /media/load-video`、`POST /avatar/resolve` | 可选的视频加载和头像定位。头像默认只查本地导出 |
| `POST /claim_transfer` | `chatId`、`chatName`、`isGroup`、`transferId`。必须由驱动独立复核付款人、收款人、状态和金额 |

失败建议返回 `ok:false`、`code` 和脱敏的 `error`。文本在明确限流或发送器忙时最多重试一次，未知投递结果应人工核对。路径型附件要求双方可访问同一个受限暂存目录。

## 可选 Linux 桌面驱动

已有独立驱动可略过本节。自带驱动面向 Linux X11 和 Python ≥3.11。以下安装命令供部署时使用，离线环境请使用已审核的本地依赖包。

```sh
umask 077
python3 -m venv .venv
.venv/bin/python -m pip install -r driver/requirements.txt
```

按功能安装系统工具。压缩消息需要 `zstd`，预览需要 `ffmpeg`、`ffprobe`，桌面交互依赖可用的 `DISPLAY`、`wmctrl`、`xdotool`、`xclip`、`pgrep`、`xwininfo` 和 Tesseract（简体中文及英文语言包）。桌面布局、语言、焦点和缩放都会影响识别。

仅传入有权使用的普通 SQLite 导出目录 `WECHAT_DB_DIR`，另设 `WECHAT_SELF_WXID` 和与桥接器一致的 `WECHAT_BRIDGE_TOKEN`。默认驱动端口 18866，上报到 `127.0.0.1:18867`。保持 `WECHAT_DRY_RUN=true`、`WECHAT_ENABLE_SEND=0`，从项目根目录运行以下命令。

```sh
. .venv/bin/activate
node start-driver.mjs
```

导出要匹配当前读取器的表结构，支持 `contact/contact.db` 中的 `contact`、`session/session.db` 中的 `SessionTable` 和 `message/message_数字.db` 或 `message/msg_数字.db` 中的 `Name2Id` 与 `Msg_<会话ID的MD5>`。媒体和头像还会用到 `message/message_resource.db`、`head_image/head_image.db`，以及导出目录旁的 `msg/attach`、`msg/file`、`msg/video` 和 `cache`。请将这些资源置于独立的已授权导出树内。读取使用 SQLite 只读模式，游标另存到 `WECHAT_DRIVER_STATE`。

**静态快照不能提供实时消息。** 驱动启动时从当前进度开始，后续须由授权来源持续更新兼容导出。需要及时的消息回执时，优先核对独立驱动能力。自带启动器只传驱动白名单变量，不传模型密钥、远程工具或转账配置。自带视频模块支持前台定位和可选的专用桌面导航，详见[布局限制](VIDEO_PRELOAD.md#专用-x11-导航)。请使用支持 POSIX 权限的 Linux 文件系统，WSL 的 Windows 挂载目录可能因属主或 0777 权限被拒绝。

## 离线验证

推荐 Node.js 24（含 `node:sqlite`）、Python ≥3.11、Pillow ≥10。先按上节安装并激活环境。Node 核心无第三方 npm 依赖。Linux 生产视频预览使用 `/usr/bin/ffmpeg` 和 `/usr/bin/ffprobe`，需支持 MPEG-4、H.264 和 JPEG。测试支持 PATH 中的工具，缺失时会明确跳过相关媒体用例。Windows 将 `python3` 换为 `python`，跳过最后一行 Linux 双进程测试。

请在干净的解压目录执行，勿带入部署用的 `.env` 或运行数据。WSL 请先设置 `umask 077`，再将 ZIP 解压到当前用户拥有的 Linux 原生目录，使用 Linux 版 Node、Python 和媒体工具。不要在 Windows 挂载盘放宽权限检查。

```sh
node --check settings/public/app.js
node demo.mjs
node bridge/scripts/start-smoke.mjs
node test.mjs
python3 -I -B -X utf8 driver/run_tests.py
python3 -I -B -S tests/test_apply_video.py
python3 -I -B -S tests/test_video.py
python3 -I -B -X utf8 tests/test_video_ui.py
python3 -I -B -S tools/apply_video.py . --check
python3 -I -B -X utf8 tests/test_linux_pair.py
```

`node test.mjs` 已包含中文设置、六个后端及两组 Node 视频测试。入口预检应为 `unchanged`。最后一项使用两个正式启动器、合成 SQLite 导出、空白配置和回环端口，验证未 @ 群视频可命中缓存；不调用真实桌面。[实测范围](FEATURES.md#验证记录) · [可选 SDK 契约验证](ADAPTERS.md#linux-契约验证) · [最小 Linux CI](.github/workflows/offline.yml)（准备依赖需要网络，测试只使用本地模拟）。

## 常见问题

**收到 202 却没有回复？** 先看 `ignored` 和名单，确认群里正确触发了 @，再考虑合并等待、去重、群限流及双方发送开关。默认配置会在桥接器本地停止投递。

**启动报缺少令牌或返回 401？** 检查根目录配置、进程环境覆盖和两端 Bearer 值，不要把凭据复制进日志。演示自带一次性令牌，与常驻服务无关。

**模型返回 404 或无文本？** 确认基础地址只含服务前缀和版本段，模型支持 Chat Completions 非流式文本响应。检查服务日志前先脱敏。

**驱动找不到历史或附件？** 检查导出层级、表名、资源下载状态、会话和消息 ID。驱动无法从缺失的资源恢复原件，也不会自动回放旧快照。

## 发布状态

项目地址为 [linux-wechat-bridge](https://github.com/EiviNight/linux-wechat-bridge)，尚未指定许可证。使用前请阅读 [安全说明](SECURITY.md)。
