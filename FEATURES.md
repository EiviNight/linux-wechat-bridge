# 微信桥功能清单与缺口

本地验证更新于 2026-12-28。QQ 对照及上游协议沿用 2026-12-24 的资料，未联网复核。参见 [安装与使用](INSTALL.md)、[安全边界](SECURITY.md)、[Linux 接入、版本与一手来源](ADAPTERS.md)。

**已实现**表示存在实际处理路径，**可选配置**表示默认关闭或需另选，**缺依赖**表示需外部软件、资源或独立部署，**待联调**表示还需真实环境确认，**未实现**表示当前没有这项能力。P0 为启用真实业务前必须核对的风险，P1 为上线前建议补齐的能力，P2 为后续扩展。未列优先级的条目无本次已知阻断项。

## QQ 桥接功能对照

比较的是可观察的使用方式。参考清单只提供匿名符号和命令名，不能证明另一套桥已支持某项能力。下表结合公开规范和本项目的调用路径，不代表登录过 QQ 或实测过平台。

| QQ 侧能力与上游依据 | 微信侧触发和实现 | 差距与优先级 |
| --- | --- | --- |
| [OneBot 11 消息段](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)的文本、@、图片、表情、音视频 | [解析器](driver/db_reader.py)识别群员、提及、媒体和位置占位。[入站入口](bridge/src/index.mjs)按会话去重、合并、排队。群内直接 @ 可触发回复 | 部分覆盖。普通文本后端只收附件提示。缺通用语音转写、语音气泡和跨端富消息无损转换，P2 |
| [回复、合并转发及节点](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)与 [get_forward_msg](https://github.com/botuniverse/onebot-11/blob/master/api/public.md) | [parse_forward](driver/db_reader.py)展开至多 3 层、40 条、3500 字符。引用原消息后用 [`/引用信息`、`/转发概览`](bridge/src/local-insights.mjs) 查长度、附件数或可见文本标记。只读本会话唯一服务端 ID，拒绝作者、附件冲突、撤回和本地屏蔽 | 部分覆盖。标记按文本估算，不能认证转发来源。不解包远端节点，无原生引用气泡、合并转发构造或代他人发言，P1 |
| [NapCat 消息和资源 ID](https://napneko.github.io/onebot/napcat) 与 [OneBot 撤回通知](https://github.com/botuniverse/onebot-11/blob/master/event/notice.md) | [微信客户端缓存](bridge/src/wechat-client.mjs)与[归档](bridge/src/message-archive.mjs)按会话隔离。同一服务端 ID 换消息 ID 仍可去重。撤回取消关联任务，重启后保留的撤回标记也会拦截重放 | 依赖驱动通知和可用归档。普通重复事件仍受进程内容量限制。缺跨重启投递确认、主动撤回已发内容，P0 |
| [戳一戳、群成员和禁言通知](https://github.com/botuniverse/onebot-11/blob/master/event/notice.md) | [拍一拍处理](bridge/src/pat-limiter.mjs)复核发起人、目标、本人，合并限速。表情可用 [`/表情搜`、`/表情统计`](bridge/src/chat-features.mjs) 和 [`/存表情`](bridge/src/sticker-controls.mjs)，需启用表情库并具备素材权限 | 不主动拍人。没有完整入群、退群、禁言等成员通知，P2 |
| [群禁言、移除成员、群资料、请求处理](https://github.com/botuniverse/onebot-11/blob/master/api/public.md) | 管理员用 [`/group list\|add\|del`](bridge/src/commands.mjs) 管桥接名单，[拉黑、解除拉黑、拉黑列表](bridge/src/group-blacklist.mjs)只影响本群桥接处理。直接 @ 后 `/群策略` 查开关、限流和本地屏蔽人数 | **无微信原生群管**。没有踢人、禁言、设管理员、改群名片、审批好友或入群申请。需受支持的平台接口及权限，P2 |
| 本地指令、私聊管理和诊断 | [本地查询](bridge/src/local-insights.mjs)提供 `/本地帮助`。管理员私聊用 `/private list` 查看精确名单数量及全量开关，`/private check <ID>` 检查命中。名单编辑在[本机设置](settings/README.md)。管理员另有 `/help`、`/ping`、`/status`、`/reset`，私聊查看 `/context`、`/chats` 或调整 `/dryrun` | 私聊检查不回显名单、不接受增删，不检查真实投递条件。诊断需可信驱动，P1 |
| 统计、爬楼、互动风格 | [`/我的统计`、`/统计`、`/stats`](bridge/src/local-insights.mjs)返回条数、引用、附件及合并转发文本数。[群摘要](bridge/src/chat-summary.mjs)支持 `/总结`、`/summary`、`/爬楼`、`/我的总结`、`/年度总结`。另有 `/哈气`、`/hiss`、`/heartflow` | 本地统计依赖 Node SQLite。摘要可走模型，平台归档需另授权。无长期跨平台统一报表，P2 |
| 记忆、好感、额度、任务与交付 | [命令](bridge/src/commands.mjs)支持 `/memory`、`/记住`、`/好感度`、`/quota`。[任务模块](bridge/src/job-watcher.mjs)保留 `/codex`、`/neon`、绘图、审批、回执和提醒的适配路径 | 依赖 AGY、工具授权及独立服务。未附远端记忆库、任务执行器、联网检索服务或恢复守护进程，P0。不能把命令解析等同于服务可用 |
| [AstrBot 的 OneBot 反向 WebSocket](https://docs.astrbot.app/platform/aiocqhttp.html) 和 [QQ 官方机器人](https://docs.astrbot.app/platform/qqofficial.html) | 微信端选择 [astrbot](bridge/src/backends/astrbot.mjs)，使用已授权 OpenAPI 收集文本后分段回送 | 未提供 QQ 协议端、原生流式微信气泡、主动推送或 AstrBot 原生微信插件页，P1 |
| [MaiBot 平台接入](https://docs.maibot.chat/manual/adapters/)与[插件网关](https://docs.maibot.chat/develop/adapters/) | [麦麦插件](adapters/maibot/plugin.py)用 MessageGateway，桥侧为同机 Linux 套接字。插件清单和示例给出 `node settings/server.mjs` 入口 | 未复用 QQ 身份或名单。缺持续目标、跨轮平台身份、媒体往返与完整宿主联调，P1 |

**本地查询规则**　上表中由 [local-insights.mjs](bridge/src/local-insights.mjs) 处理的命令在归档和模型接入前分流，群聊须直接 @，每个会话每分钟最多 8 次。群内全会话统计和群策略仅限桥接管理员。`/我的统计` 按本人 ID 过滤，默认最近 100 条，支持 1–500 条或上海时间的「今天」「昨天」（最多 500 条）。只返回数量和固定提示，不回放原文，不执行引用里的命令。回送依然受发送权限约束。

## 微信控制与桥接

| 功能 | 状态 | 代码依据、范围与缺口 | 优先级 |
| --- | --- | --- | --- |
| 独立中文设置中心 | 已实现 | [服务](settings/server.mjs)、[字段](settings/schema.mjs)、[校验](settings/config.mjs)、[保存](settings/store.mjs)。在根目录执行 `node settings/server.mjs`。仅回环，凭据不回显，版本冲突拒写，旧配置原样备份。Linux 需真实 POSIX 文件权限 | P0 |
| 离线演示和常驻启动 | 已实现 | [demo](demo.mjs) 仅向临时模拟驱动回送一条消息。[正式入口](start.mjs) 要求独立令牌，默认回环监听 | — |
| 驱动协议 | 已实现、待联调 | [桥](bridge/src/index.mjs)与[驱动](driver/driver_server.py)均检查 Bearer。支持健康、目录、入站、发送、演练、媒体和收款路由。202 仅表示受理，调用方需可信 | P0 |
| 消息来源 | 已实现、缺依赖、待联调 | [读取器](driver/db_reader.py)只读兼容的普通 SQLite 导出，轮询和游标续读。需持续更新的授权导出，压缩内容可能需 zstd。静态快照不产生新消息 | P0 |
| 身份与权限 | 已实现、可选配置 | [配置](bridge/src/config.mjs)与[命令](bridge/src/commands.mjs)区分私聊、群、管理员、文件助手、付款人。名单默认空，昵称和引用不授权。无法自行验证独立驱动声明的身份 | P0 |
| 路由与消息顺序 | 已实现 | [入站处理](bridge/src/index.mjs)区分私聊与群，识别 @、唤醒、引用及合并转发。去重、自发过滤、合并后按[会话队列](bridge/src/queue.mjs)串行请求，跨会话限并发。部分本地管理指令可独立执行 | — |
| 撤回与去重 | 已实现、未实现 | [主流程](bridge/src/index.mjs)过滤撤回引用、取消关联运行并检查投递。进程内去重有界，未实现跨重启的端到端恰好一次投递，不能清除平台已经收到的内容 | P0 |
| 真实文字、图片、文件与表情发送 | 可选配置、缺依赖、待联调 | [发送器](driver/gui_sender.py)保留 Linux X11 窗口与会话核验、输入、截图、OCR 和回执。[客户端](bridge/src/wechat-client.mjs)有发送总闸。自带驱动还需允许目标、退出演练及附件目录授权。未操作真实桌面 | P0 |
| 长回复与投递失败 | 已实现 | [分段](bridge/src/splitter.mjs)和[投递](bridge/src/index.mjs)依次发送。默认私聊 3 × 1200，群聊 2 × 240，直接群回复可调至 8 段。超预算截尾，部分已送达不整轮重发，未实现断点补发 | P1 |
| 拍一拍 | 已实现、待联调 | [解析](driver/db_reader.py)和[合并限速](bridge/src/pat-limiter.mjs)校验目标、合并重复触发。未提供主动操作微信拍一拍界面的接口 | P2 |
| 群名单与屏蔽 | 已实现、可选配置 | [管理命令](bridge/src/commands.mjs)支持查看、增删群名单及[成员屏蔽](bridge/src/group-blacklist.mjs)，仅改变桥接策略。未实现微信踢人、禁言等原生群管理 | P2 |
| 会话管理 | 已实现 | [命令](bridge/src/commands.mjs)保留帮助、状态、上下文、重置、会话目录、演练和模型切换。模型切换只对 AGY 与 OpenAI 启用。可持久化的指令会更改当前配置 | — |
| 本地历史与摘要 | 已实现、可选配置 | [存储](bridge/src/store.mjs)、[归档](bridge/src/message-archive.mjs)、[群统计](bridge/src/chat-summary.mjs)支持历史查询、按时间或成员抽样。滚动压缩另见[摘要器](bridge/src/summary.mjs)。平台归档外发另需明确开启 | P0 |
| 群主动回复、续聊与风格 | 可选配置、待联调 | [Heartflow](bridge/src/heartflow.mjs)有判断、冷却、密度、主动次数与过期判定，默认关闭。另有[风格与互动命令](bridge/src/chat-features.mjs)。判断及视觉服务可能外发数据 | P1 |
| 普通群模型限流 | 已实现、可选配置 | `GROUP_REPLY_LIMIT_ENABLED=1` 后，[入口](bridge/src/index.mjs)在每群队列按[滚动窗口](bridge/src/context.mjs)计入模型轮次，含直接 @。默认冷却 15 秒、每小时 30 轮，0 表示此项不限。按处理轮次计数，失败也计入。私聊、独立指令、单独拍一拍及支付直达事件另行处理 | — |
| 本地媒体与视频 | 已实现、可选配置 | [预加载](bridge/src/video-preload.mjs)默认查获准私聊和群聊的新视频，群内无需 @，不改变回复规则。[驱动](driver/driver_server.py)默认不操作桌面。[视频预览](bridge/src/video-preview.mjs)需 FFmpeg、ffprobe。头像联网回退默认关 | P1 |
| 原生视频控件 | 已实现、可选配置 | [定位器](driver/video_locator.py)要求播放三角和下载箭头合计唯一，另核对气泡与封面。[前台加载](driver/video_ui.py)需独立授权，双帧复核后才可点击。无播放器也可等待原片；点击或出现播放器不代表成功，桥侧须重新解析确认 `original`。[判读与升级](VIDEO_PRELOAD.md#聊天气泡定位) | P1 |
| X11 会话导航 | 已实现、可选配置、待联调 | [驱动启动器](start-driver.mjs)传递 `WECHAT_VIDEO_NAVIGATE`，仅显式 1。[指定布局](VIDEO_PRELOAD.md#专用-x11-导航)下优先直达唯一可见私聊，未操作且原窗静止才可回退到搜索。直达复核或动作失败不再搜索。单 emoji OCR 例外仅限从已知群切到纯文字私聊。其他桌面布局和完整导航路径仍需分别验证 | P0 |
| 表情管理 | 可选配置、缺依赖 | [表情库](bridge/src/sticker-vault.mjs)和[控制](bridge/src/sticker-controls.mjs)支持收藏、检索、删除、包管理、自动收集。需本地资源目录，在线包、描述或向量服务另需授权 | P2 |
| 转账、红包 | 可选配置、待联调 | [入站处理](bridge/src/index.mjs)与[驱动复核](driver/driver_server.py)保留已有入账转账确认和红包事件处理。默认关闭收款。金额、身份、状态和真实界面仍需核对。无对外付款或自动抢红包入口 | P0 |
| 内部工具与外部脚本 | 可选配置、缺依赖 | [工具入口](bridge/src/chat-tools.mjs)受鉴权、开关和会话名单约束，可查摘要、头像、转发与表情。[/m7 快捷命令](bridge/src/march-shortcuts.mjs)还需部署者脚本和管理员身份。均不默认开放给模型 | P0 |
| 多微信身份、原生实时接口 | 未实现 | 会话键以会话类型及 ID 区分。请为不同微信身份分开进程、端口、数据和令牌。仓库未提供通用实时数据源或 Windows GUI 驱动 | P1 |

## 对话后端与机器人平台

[注册表](bridge/src/backends/registry.mjs)仅按固定名称选择受信模块。[入口](bridge/src/backends.mjs)统一队列调用与结果。普通模块工厂只获得选中配置和公共文本参数。AGY 专用进程池、媒体、远端任务、静默监控及管理授权不随其他模块启动。使用同一目录并不隔离既有微信归档。

| 模块 | 状态 | 实现与边界 | 优先级 |
| --- | --- | --- | --- |
| [mock](bridge/src/backends/mock.mjs) | 已实现 | 默认本地文本回显，常驻服务仍受微信发送开关控制 | — |
| [OpenAI 兼容接口](bridge/src/backends/openai.mjs) | 已实现、可选配置、待联调 | Chat Completions 非流式文本、有限历史、引用、用量、超时与拒绝重定向。未实现 Responses API、工具调用或附件上传 | P2 |
| [Antigravity / AGY](bridge/src/backends/agy.mjs) | 已实现、可选配置、缺依赖、待联调 | 选中后经 SSH 使用[双向 stream-json](bridge/src/agy-stream.mjs)、工作进程池、续聊、重建与取消。需 OpenSSH、已核验主机、远端 Python 与匹配的 agy。未连远端，未提供独立本地 AGY 启动模式 | P0 |
| AGY 媒体、任务、提醒和中继 | 可选配置、缺依赖、待联调 | [收发目录](bridge/src/media.mjs)、[任务与提醒](bridge/src/job-watcher.mjs)、[额度静默](bridge/src/gemini-quiet.mjs)、[中继](bridge/src/gemini-relay.mjs)各有前置条件。远端记忆、好感、额度、任务等部署资源未随附 | P0 |
| AGY 候选模型 | 未实现 | `AGY_FALLBACK_MODELS` 有配置解析，未见按此列表自动轮换模型的调用。静默或中继不代表自动轮换 | P2 |
| [DeepSeek Harness](bridge/src/backends/dsh.mjs) | 已实现、可选配置、缺依赖、待联调 | Linux SDK 与 CLI 0.3.0rc2。每轮新工作区、[禁工具补丁](bridge/src/backends/dsh.patch.yml)、标准输入和进程组取消。前版记录为真实运行时接合成推理端，本次只测模拟调用。未测在线推理和跨轮 DSH 原生会话 | P0 |
| [MaiBot 客户端](bridge/src/backends/maibot.mjs)与[麦麦插件](adapters/maibot/plugin.py) | 已实现、可选配置、缺依赖、待联调 | MaiBot 1.5.0、SDK 2.24.0。双向 MessageGateway、Linux 本地认证、临时目标、分条收集和迟到拒收。宿主可能不回复。未测完整宿主，未实现持续的麦麦身份、主动推送和非文本回传 | P1 |
| [AstrBot](bridge/src/backends/astrbot.mjs) | 已实现、可选配置、待联调 | 4.30.5 OpenAPI。专用 chat 密钥、配置档、会话归属、SSE 分帧、结束校验和中断换会话。未测完整宿主，未提供上游强制停机、附件和主动 IM 推送 | P1 |
| 生产隔离与跨平台联调 | 待联调、未实现 | 两个平台须单独关闭不受信工具与跨会话共享。确认开关不能验证宿主内部策略。一个进程选择一个适配器，未实现按联系人动态分配不同后端 | P0 |

## 验证记录

**此前实机验证**：已定位原生下载箭头并取得 MP4。该结果只说明已验证场景可行，不代表所有视频都会落盘。未随包提供实机样本或运行记录。

**本轮离线回归**在两端分别解压同一份交付 ZIP，按 [离线验证命令](INSTALL.md#离线验证)运行。Node 总数已包含设置套件的 18 项、适配器与两组视频检查。Python 按测试方法计数，同一方法内的多组输入不另计。演示、启动、预检与复跑均不计入合计。

| 套件 | Windows | WSL Ubuntu 24.04 |
| --- | --- | --- |
| Node 24.15.0 | 317 通过，1 项 Linux 权限测试跳过 | 原生 318 通过 |
| Python 驱动 / 移植脚本 / 视频 UI | 102 / 4 / 124 通过 | 102 / 4 / 124 通过 |
| Python 视频资源 | 11 通过 | 原生 11 通过 |
| Linux 双进程入站 → 缓存 | 不适用 | 1 通过，未 @ 合成群视频出现 `queued` 和 `original` |
| **合计** | **558 通过，1 跳过，0 失败** | **560 通过，0 跳过，0 失败** |

- [视频 UI 测试](tests/test_video_ui.py)用合成 JPEG、RGB 帧和模拟 X11 核对箭头与播放三角冲突、内嵌图标、相似封面、侧栏复核、窗口变化及日志脱敏。无播放器时，原片延迟出现且连续两次探测一致才通过。原片只出现一次、两次之间回到封面、文件持续变大均须拒绝确认，且不补点。
- [Linux 双进程测试](tests/test_linux_pair.py)只验证自然缓存。它要求合成群视频恰好入队一次，出现 `status=original` 且没有加载请求状态。该用例使用合成容器，解码能力由独立媒体测试验证。
- Windows：Python 3.14.5、Pillow 12.2.0。仅跳过 Linux 文件权限、软链接和不安全目录测试，该项已在 Linux 通过。
- WSL Ubuntu 24.04：Python 3.12.3、Pillow 10.2.0。以非特权用户在 Linux 原生临时目录（ext4，`umask 077`）运行，使用 Linux 版 Node 和媒体工具。
- 媒体验证：两端视频拼图、并发预览和合成视频解析与解码均通过，已计入上表。Linux 端校验 Ubuntu 仓库签名、索引和软件包 SHA-256 后，临时解包 FFmpeg / ffprobe 6.1.1-3ubuntu5 及依赖，未安装系统包，依赖不随 ZIP 分发。
- 两端演示各收到一条 mock 回复；正式启动检查 `/health` 无认证 401、认证后 200；视频入口预检 `unchanged`。设置页验证中文静态资源、接口、保存及权限，不代表实机浏览器交互验收。
- 六个后端均测试配置和模拟路径。本轮未复跑需额外 SDK 的[可选契约测试](ADAPTERS.md#linux-契约验证)，未连接真实微信、账号、桌面或外部业务服务，未在 GitHub 运行 CI。
