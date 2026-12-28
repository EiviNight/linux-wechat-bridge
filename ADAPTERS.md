# Linux 入门与适配器

适配基线核对日期为 2026-12-24。下列版本用于固定协议。升级前重新运行契约测试，特别要核对工具列表、消息字段和结束事件。完整微信驱动和账号均不属于这三个连接模块的安装前提。

## Linux 快速开始

在独立目录中使用 Node.js 24。以下检查不需要账号、网络或第三方 npm 包。

```sh
node demo.mjs
node bridge/scripts/start-smoke.mjs
```

常驻前在根目录运行 [`node settings/server.mjs`](settings/README.md)，在「模型后端」选择连接。页面独立运行，只编辑桥侧根目录文件，不负责配置平台宿主。也可参考[配置样例](.env.example)新建仅本人可读的 `.env`，填入独立的 `WECHAT_BRIDGE_TOKEN`，先保留 `BACKEND=mock`，执行 `node start.mjs`。不要将整个文件交给驱动或平台。切换时只应用下面一组配置并重启。不要覆盖已有配置。

- 初次检查保留空名单、`WECHAT_ENABLE_SEND=0`、`WECHAT_ENABLE_TRANSFER=0`、`WECHAT_ENABLE_TOOLS=0`。即使禁发，允许的消息也可能进入归档和所选上游。仅用合成消息测试。
- 一个进程服务一个微信身份，共用原有[入站和回送协议](INSTALL.md#http-驱动协议)。同一私聊或群按队列串行处理，短时间内的输入可能合并。各进程应分开端口、令牌、会话目录和缓存。切换到新数据接收方时也应分开数据目录。切换模块会隔离续聊标识、摘要和模型覆盖，但不会删除原有微信归档。
- 两种平台由各自宿主选模型。请用独立的、只处理文字的实例，禁止系统命令、代码执行、文件、联网工具、MCP、付费操作、管理插件、自动转发、其他 IM 账号和跨会话记忆。确认后才能打开对应 `TEXT_ONLY_CONFIRMED`。这是部署者声明，桥接器无权读取或锁定宿主策略。无法确保时保持关闭。
- 平台接收本轮文本、引用、附件占位和批内成员序号，不传附件字节、驱动令牌或路由 ID 字段。正文自身仍可能含个人信息。麦麦和 AstrBot 默认拒绝归档总结，`PLATFORM_INCLUDE_SUMMARY=1` 会附带群内统计、昵称和抽样原文，须单独审查。
- `MODEL_TIMEOUT_MS` 默认 180000。超时、撤回或连接中断均不重发模型请求。取消本地等待无法保证宿主停止生成、扣费或清除历史。仅本桥决定回送目标。按[分段预算](INSTALL.md#配置速查)依次投递，超长截尾，不自动发文件。微信真实投递须另行满足[发送条件](SECURITY.md)。

## DeepSeek Harness

[官网](https://www.deepseek.com/harness/) · [上游 SDK 指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/docs/user/guide/python-sdk.md) · [sdk-minimal 插件树](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/bundle/sdk-minimal/README.md) · [SDK 发行包](https://pypi.org/project/deepseek-harness-sdk/0.3.0rc2/) · [Linux 运行时](https://pypi.org/project/deepseek-harness-runtime-bin/0.3.0rc2/)

固定 `dsh-v0.3.0-rc.2`，Python SDK 和 runtime-bin 均为 `0.3.0rc2` 预发布版。Linux x64、arm64 有运行时包，前版在 x64 核对过运行时，本轮仅跑离线模拟。推荐 Python 3.12 的独立环境。

```sh
python3.12 -m venv .venv/dsh
.venv/dsh/bin/python -m pip install 'deepseek-harness-sdk==0.3.0rc2' 'deepseek-harness-runtime-bin==0.3.0rc2'
```

```dotenv
BACKEND=dsh
DSH_PYTHON=/absolute/path/to/linux-wechat-bridge/.venv/dsh/bin/python
DSH_MODEL=deepseek-flash
DSH_API_KEY=
DSH_BASE_URL=
```

将解释器改为本机绝对路径，单独提供 DSH 的模型凭据。基础地址空值使用官方地址。自定义端须兼容该版本的 [DeepSeek Messages](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/packages/llm/llm-deepseek/src/messages-api.ts)，测试端收到 `POST /v1/messages`。普通 Chat Completions 服务请选 `openai`。

[Node 模块](bridge/src/backends/dsh.mjs)通过标准输入传给[Python 助手](bridge/src/backends/dsh.py)，后者用 `DeepSeekHarness.run` 驱动随包 CLI 的 stdio JSON-RPC。每轮使用新的工作目录与 Harness home，输入为序列化的有限对话，避免把用户斜杠文本当命令。只返回已完成的助手正文。上下文由桥接端维护，未复用 DSH 持久会话。

**不能裸用默认 sdk-minimal 接收消息。** 它本身带有终端和读图能力。[随附补丁](bridge/src/backends/dsh.patch.yml)改用只读策略，禁用终端、文件工具、MCP 资源、工作路径提示、标题生成、重试插件和会话检查点。WSL 挂载目录上的首轮检查点曾阻塞请求。脚本核对包版本，不符合即停止。超时终止本轮进程组，正常退出及可捕获失败时清理临时目录。进程强制退出后检查数据目录下的 `.dsh-*`。补丁不能替代操作系统隔离，应使用专用低权限用户和受限出网。

## MaiBot

[麦麦官网](https://maibot.chat/) · [MaiBot v1.5.0](https://github.com/Mai-with-u/MaiBot/releases/tag/v1.5.0) · [Linux 安装](https://docs.maibot.chat/manual/deployment/uv-tool) · [插件开发指南](https://github.com/Mai-with-u/maibot-plugin-sdk/blob/main/docs/guide.md) · [SDK 2.24.0](https://pypi.org/project/maibot-plugin-sdk/2.24.0/) · [宿主路由](https://github.com/Mai-with-u/MaiBot/blob/v1.5.0/src/platform_io/manager.py)

上游支持 uv 部署。下面用独立虚拟环境安装[同版宿主](https://pypi.org/project/MaiBot/1.5.0/)，避免全局安装。在项目根目录执行，示例使用新的实例目录。已有实例只需安装插件。

```sh
python3.12 -m venv .venv/mai
.venv/mai/bin/python -m pip install 'MaiBot==1.5.0' 'maibot-plugin-sdk==2.24.0'
.venv/mai/bin/maibot init --directory ./data/mai
cp -R adapters/maibot ./data/mai/plugins/wechat_bridge
```

桥侧设置入口也可在[插件说明](adapters/maibot/_manifest.json)和配置示例顶部找到。将[配置示例](adapters/maibot/config.example.toml)另存为实例中插件目录的 `config.toml`，或编辑 Runner 首次生成的同名配置。使用本机生成的独立高熵随机值，例如 32 个随机字节的十六进制文本，填到 `[plugin]` 的 `secret` 和桥侧 `MAIBOT_SECRET`。两端各自限制配置文件读权限。确认宿主隔离后设 `enabled = true`，用 `.venv/mai/bin/maibot run --directory ./data/mai` 启动已配置的宿主。再启动桥。

```dotenv
BACKEND=maibot
MAIBOT_SOCKET=wechat-bridge-mai
MAIBOT_SECRET=
MAIBOT_TEXT_ONLY_CONFIRMED=1
```

[客户端](bridge/src/backends/maibot.mjs)与[双向插件](adapters/maibot/plugin.py)必须在同一 Linux 网络命名空间。插件自身监听抽象 Unix 套接字，名称与 `socket_name` 一致，无公网监听或额外转发服务。使用随机挑战和双向 HMAC 验证，验过服务端才提交正文。本地协议只用于桥与插件之间，宿主侧用官方 `@MessageGateway`、`update_state`、`route_message` 和[消息字典](https://github.com/Mai-with-u/MaiBot/blob/v1.5.0/src/plugin_runtime/host/message_utils.py)。

每次请求分配临时群或私聊目标，只收活动连接的对应文本。按消息 ID 去重，忽略入站回显，拒绝错平台、错目标和过期回复。默认在最后一段后等 1500 毫秒，可调 `collect_ms` 为 100–10000。最多 32 条、合计 64000 字符，宿主等待上限 300 秒。宿主可能选择不答或晚答。临时目标不提供连续的麦麦身份，跨轮记忆、主动推送和媒体未接入。宿主可能保留这些临时会话，需要设置清理规则。

插件清单按[宿主校验器](https://github.com/Mai-with-u/MaiBot/blob/v1.5.0/src/plugin_runtime/runner/manifest_validator.py)保留必填项。`.invalid` 为本地占位，`NOASSERTION` 表示未声明许可。项目尚未指定许可证。

## AstrBot

[官网文档](https://docs.astrbot.app/) · [v4.30.5](https://github.com/AstrBotDevs/AstrBot/releases/tag/v4.30.5) · [Linux 安装](https://docs.astrbot.app/en/deploy/astrbot/package.html) · [OpenAPI 鉴权](https://github.com/AstrBotDevs/AstrBot/wiki/zh-dev-openapi) · [会话与配置校验](https://github.com/AstrBotDevs/AstrBot/blob/v4.30.5/astrbot/dashboard/services/open_api_service.py) · [SSE 生成逻辑](https://github.com/AstrBotDevs/AstrBot/blob/v4.30.5/astrbot/dashboard/services/chat_service.py)

官方自 v4.18.0 提供 API Key 接口。本实现按 4.30.5 核对，不推断早期字段兼容性。已有实例可跳过安装。以下使用[固定版本](https://pypi.org/project/AstrBot/4.30.5/)及独立工作目录。

```sh
python3.12 -m venv .venv/astr
.venv/astr/bin/python -m pip install 'AstrBot==4.30.5'
mkdir -p data/astr
(cd data/astr && ../../.venv/astr/bin/astrbot init)
(cd data/astr && ../../.venv/astr/bin/astrbot run)
```

在受控实例中配置仅文本的专用配置档。管理界面 OpenAPI 只授予 `chat`，不要授予 `chat:admin`、`*`、管理或 IM 发送权限。填写实际配置 ID 和专用 API Key。外部基础地址仅允许 HTTPS。

```dotenv
BACKEND=astrbot
ASTRBOT_BASE_URL=http://127.0.0.1:6185
ASTRBOT_CONFIG_ID=
ASTRBOT_API_KEY=
ASTRBOT_TEXT_ONLY_CONFIRMED=1
```

[适配器](bridge/src/backends/astrbot.mjs)调用[官方聊天入口](https://github.com/AstrBotDevs/AstrBot/blob/v4.30.5/astrbot/dashboard/api/open_api.py) `POST /api/v1/chat`。请求带 Bearer、匿名 `username`、随机 `session_id`、`config_id`、`message` 和流式标志。群共用同一对话身份，同一会话复用标识。重置、切换地址或配置档、流异常后重新分配。只拼接匹配的 `plain` 正文，忽略推理、工具和重复的 `complete` 全文。必须收到同一运行的 `end`，流上限 2 MiB。断流、错会话、HTTP 错误、非文本或重定向都不会投递部分正文。上游仍可能保留已提交的消息。

## Linux 契约验证

需固定版本的两个 SDK 及配套 Harness 运行时，无需安装完整机器人宿主。下面前两行是可选依赖准备，需已审核发行包。后续测试使用合成数据、回环 HTTP 和抽象套接字。在 Linux 终端的项目根目录执行。

```sh
python3.12 -m venv .venv/check
.venv/check/bin/python -m pip install 'deepseek-harness-sdk==0.3.0rc2' 'deepseek-harness-runtime-bin==0.3.0rc2' 'maibot-plugin-sdk==2.24.0'
node bridge/scripts/linux-contract.mjs "$PWD/.venv/check/bin/python"
node test.mjs
```

最后一行是全量 Node 测试，媒体工具要求见[离线验证](INSTALL.md#离线验证)。只跑适配子集可使用项目内临时目录，测试本身会清理子目录。

```sh
t=$(mktemp -d "$PWD/.test-linux-XXXXXXXX")
TMPDIR="$t" node --import ./bridge/scripts/offline.mjs --test bridge/test/adapters.test.mjs bridge/test/backends.test.mjs
rmdir "$t"
```

## 新增独立模块

1. 在 `bridge/src/backends/` 新建受审计的本地模块。只定义自己的配置，不能从消息或环境动态导入代码。将以下最小示例保存为 `echo.mjs`。
2. 在[注册表](bridge/src/backends/registry.mjs)增加 `import * as echo from './echo.mjs'`，将 `echo` 加入冻结的 `modules`。在配置样例注明 `BACKEND=echo`，同步更新 [设置页字段](settings/schema.mjs) 的 backends 枚举、专用字段和契约测试。替换已有实现时保留原注册名和接口即可。
3. `configure` 可用 `string`、`boolean`、`number`、`endpoint` 等读取器。必须返回非空 `model`。如允许管理员切换模型，另返回与注册名一致的大写 `modelEnv`，例如 `ECHO_MODEL`，并使用每轮传入的 `model`。隐藏未授权能力。
4. `create(settings, io)` 返回异步单轮函数。通用字段为 `sessionKey`、`sessionId`、`isFreshWindow`、`messages`、`context`、`featureContext`、`style`、`model` 和 `signal`。返回 `{ text }`，可附 `sessionId`、`usage`。远端会话可用 `sessionScope` 标识非敏感的部署边界及 `detachDuringRun: true` 隔离中断的运行。传递取消信号、限制响应大小、拒绝重定向和工具输出，不自行投递。
5. 用合成请求覆盖独立配置、跨会话、长文本、撤回、超时、重复、平台错误和越权标签。普通模块工厂只拿本模块配置与公共文本参数，AGY 进程池、SSH、会话恢复回调和授权分支留在专用路径。模块是可信的本地代码，注册表不提供操作系统沙箱。

```js
export function configure({ string }) {
  return { model: 'echo', prefix: string('ECHO_PREFIX', '收到 ') }
}

export function create({ prefix }) {
  return async ({ messages, signal }) => {
    signal.throwIfAborted()
    return { text: prefix + messages.map(m => m.text).join(' ') }
  }
}
```
