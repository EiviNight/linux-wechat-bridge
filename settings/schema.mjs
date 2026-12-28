// The only writable keys. This module contains no environment values from disk.
export const backends = {
  mock: ['本地模拟', '生成本地模拟回复。是否投递仍由发送设置决定。'],
  agy: ['AGY', '通过 SSH 使用 Antigravity。请提前核验主机身份，配置可信的远端工作区。'],
  openai: ['OpenAI 兼容', '使用 Chat Completions 接口，服务地址后自动追加 /chat/completions。'],
  dsh: ['Linux DSH', '使用本地 DeepSeek Harness。仅支持 Linux，需要预装 Python 环境。'],
  astrbot: ['AstrBot', '连接已配置好的 AstrBot 纯文本服务。'],
  maibot: ['MaiBot', '通过同机 Linux 消息网关插件接入。请在麦麦实例内单独配置插件并启用。'],
};

export const pages = {
  connect: ['连接设置', '预览配置中的连接关系。此页不检测服务在线状态。', 'link'],
  driver: ['微信驱动', '配置 Linux 桌面驱动的本机端口、账号标识和数据来源。', 'monitor'],
  send: ['消息发送', '分别控制桥接投递与驱动模拟，默认关闭发送。', 'send'],
  access: ['会话白名单', '限定可处理的会话。名单留空时拒绝该类会话。', 'users'],
  groups: ['群聊限制', '调整群内回复频率、消息条数和文件大小限制。', 'sliders'],
  video: ['视频加载', '控制视频自动加载的范围和桌面交互方式。', 'video'],
  model: ['模型后端', '选择回复来源并配置对应参数。切换后保留其他后端的设置。', 'box'],
};

const port = {type:'int', min:1, max:65535};
const flag = {type:'bool'};
const secret = {type:'secret', maxLength:4096};
const url = {type:'url', wide:true, required:true, placeholder:'https://…'};
const list = {type:'list', wide:true, maxLength:16384};
const model = {type:'model', required:true};
const bit = {...flag, binary:true};
const video = [
  ['WECHAT_AUTO_LOAD_VIDEO','允许驱动加载视频',false,'驱动端主开关。真实动作还需桥与驱动允许发送、驱动退出模拟并授权此会话。',bit],
  ['WECHAT_VIDEO_PRELOAD_PRIVATE','私聊预加载',true,'后台检查已授权私聊的新视频缓存。',bit],
  ['WECHAT_VIDEO_PRELOAD_GROUP','群聊预加载',true,'检查已授权群的新视频，无需 @，不改变群回复规则。',bit],
  ['WECHAT_VIDEO_ALLOW_CLICK','允许请求点击',true,'关闭后禁止后台和明确请求两种点击，仍可查缓存。开启也必须通过驱动授权。',bit],
  ['WECHAT_VIDEO_HISTORY','查找历史面板',false,'只定位已经核验的新视频，不回扫旧消息。',bit],
  ['WECHAT_VIDEO_NAVIGATE','专用 X11 桌面导航',false,'默认不切换。仅在独占 X11 桌面开启。原会话和目标须唯一，优先直达侧栏可见私聊。仅在尚未操作且原窗静止时可改用搜索，搜索结果也须唯一。',bit],
];
const maibot = [
  ['MAIBOT_SOCKET','抽象套接字名称','wechat-bridge-mai','同一 Linux 网络命名空间，与插件 socket_name 一致。',{type:'socket',required:true}],
  ['MAIBOT_SECRET','独立共享认证值','','与插件 secret 一致，32 到 128 位可打印 ASCII，无空格。',{...secret,required:true,minLength:32,maxLength:128}],
  ['MAIBOT_TEXT_ONLY_CONFIRMED','确认麦麦仅处理文本',false,'确认专用宿主已禁用工具和跨账号共享。',{...flag,required:true}],
];

export const sections = [];
export const fields = Object.create(null);
function section(page, title, icon, rows, backend) {
  const keys = [];
  for (const [key,label,initial,hint,options] of rows) {
    fields[key] = {page,label,initial,hint,type:'text',maxLength:1024,...options,backend};
    keys.push(key);
  }
  sections.push({page,title,icon,keys,backend});
}

section('connect','服务地址','server',[
  ['WECHAT_BRIDGE_HOST','监听主机','127.0.0.1','仅允许本机回环地址。',{type:'select',choices:['127.0.0.1','localhost','::1']}],
  ['WECHAT_BRIDGE_PORT','桥接端口',18867,'取值范围 1 – 65535。',port],
  ['WECHAT_DRIVER_URL','微信驱动地址','http://127.0.0.1:18866','本机可使用 HTTP，远端须使用 HTTPS。请勿包含凭据、查询参数或片段。',url],
]);
section('connect','身份验证','key',[
  ['WECHAT_BRIDGE_TOKEN','共享令牌','','启动桥接必填。请在桥接和驱动两端使用同一高强度随机值。',{...secret,required:true}],
]);
section('driver','本机驱动','monitor',[
  ['WECHAT_DRIVER_PORT','驱动端口',18866,'请与连接设置中的本机驱动地址保持一致。',port],
  ['WECHAT_SELF_WXID','自身微信 ID','','自带驱动必填，用于识别自己发出的消息。',{type:'id',placeholder:'wxid_…'}],
  ['WECHAT_DB_DIR','授权导出目录','','已授权的 SQLite 导出目录。设置页不会打开此目录。',{type:'path',wide:true,placeholder:'/path/to/export'}],
]);
section('send','投递权限','send',[
  ['WECHAT_ENABLE_SEND','允许发送消息',false,'允许桥接器向驱动投递回复，包括本地模拟后端生成的回复。',bit],
  ['WECHAT_DRY_RUN','驱动模拟模式',true,'开启时驱动只模拟投递。关闭后，具备发送权限的驱动可能真实操作微信。',flag],
  ['WECHAT_DRIVER_ALLOWED_CHATS','驱动发送名单','','填写允许投递及视频操作的精确会话 ID，使用逗号分隔。',list],
]);
section('send','消息处理','sliders',[
  ['DEBOUNCE_MS','消息合并窗口',8000,'合并同一会话的连续消息。',{type:'int',min:0,unit:'毫秒'}],
  ['MAX_CONCURRENCY','最大并发数',3,'跨会话同时处理的任务数。',{type:'int',min:1,unit:'个'}],
]);
section('access','允许的会话','users',[
  ['WECHAT_ALLOWED_PRIVATE','私聊白名单','','精确微信 ID，使用逗号分隔。',{...list,placeholder:'wxid_a, wxid_b'}],
  ['WECHAT_ALLOWED_GROUPS','群聊白名单','','精确群 ID，保留 @chatroom 后缀，使用逗号分隔。',{...list,placeholder:'123456@chatroom, 789012@chatroom'}],
]);
section('access','群内唤醒','at',[
  ['WECHAT_SELF_NAMES','唤醒名称','','用于识别群内提及，多个名称用逗号分隔。名称不会授予权限。',list],
]);
section('groups','回复限流','clock',[
  ['GROUP_REPLY_LIMIT_ENABLED','限制普通群对话',false,'开启后按群限制模型对话轮次，包括直接提及。独立指令、拍一拍和支付事件沿用各自策略。',flag],
  ['GROUP_REPLY_COOLDOWN_SEC','回复冷却时间',15,'同群两次模型处理的最小间隔，0 不限。',{type:'int',min:0,unit:'秒'}],
  ['GROUP_MAX_REPLIES_PER_HOUR','每小时回复上限',30,'每群滚动一小时，0 不限。',{type:'int',min:0,unit:'次'}],
  ['GROUP_MAX_BUBBLES','单次消息上限',2,'一轮群回复最多拆分的消息条数。',{type:'int',min:1,unit:'条'}],
]);
section('groups','群文件','file',[
  ['GROUP_MAX_FILE_MB','文件大小上限',50,'不能超过部署中已批准的文件大小上限。',{type:'int',min:1,unit:'MB'}],
]);
section('video','自动加载策略','video',video);
section('model','对话后端','box',[
  ['BACKEND','后端类型','mock','',{type:'backend',choices:Object.keys(backends),wide:true}],
]);
section('model','OpenAI 兼容接口','link',[
  ['OPENAI_BASE_URL','基础地址','','填写服务前缀，可包含版本段，例如 /v1。',url],
  ['OPENAI_MODEL','模型名称','','填写服务实际支持的模型标识。',{...model,wide:true}],
  ['OPENAI_API_KEY','API 密钥','','服务要求 Bearer 认证时填写。',secret],
],'openai');
section('model','Antigravity · SSH','server',[
  ['AGY_SSH_HOST','SSH 主机','','主机名或 IP 地址。',{type:'host',required:true}],
  ['AGY_SSH_PORT','SSH 端口',22,'',port],
  ['AGY_SSH_USER','SSH 用户','','',{type:'user',required:true}],
  ['AGY_REMOTE_CWD','远端工作目录','','远端 Linux 绝对路径。',{type:'path',required:true}],
  ['AGY_SSH_KNOWN_HOSTS','主机指纹文件','','仅接受 .ssh 目录下的绝对路径，请预先独立核验主机。',{...secret,pathOnly:true}],
  ['AGY_MODEL','模型名称','gemini-helium-medium','',model],
  ['AGY_ENABLE_MEDIA','允许传输附件',false,'允许向已核验的 SSH 主机传送媒体和取回生成文件。请确认工作区隔离与留存策略。',flag],
  ['AGY_FALLBACK_MODELS','候选模型列表','gemini-4-carbon-medium,gemini-4-neon-low,gemini-4-hydrogen-medium','仅保存列表，当前版本不会自动切换。',{type:'models'}],
  ['AGY_SSH_KEY','SSH 私钥路径','','仅填 ~/.ssh 下密钥的绝对路径，禁止粘贴私钥内容。',{...secret,pathOnly:true}],
],'agy');
section('model','DeepSeek Harness','box',[
  ['DSH_PYTHON','Python 解释器','','选择可信解释器。其他路径由部署者在文件中设置。',{type:'python',required:true}],
  ['DSH_BASE_URL','Messages 服务地址','','留空使用 https://api.deepseek.com。需兼容 /v1/messages。',{...url,required:false}],
  ['DSH_MODEL','模型名称','deepseek-flash','',model],
  ['DSH_API_KEY','API 密钥','','Linux DSH 认证必填。',{...secret,required:true}],
],'dsh');
section('model','AstrBot 服务','link',[
  ['ASTRBOT_BASE_URL','基础地址','http://127.0.0.1:6185','使用已授权的服务地址。',url],
  ['ASTRBOT_CONFIG_ID','配置 ID','','指定上游纯文本配置。',{type:'id',required:true,wide:true}],
  ['ASTRBOT_API_KEY','API 密钥','','AstrBot 认证必填。',{...secret,required:true}],
  ['ASTRBOT_TEXT_ONLY_CONFIRMED','确认上游仅处理文本',false,'请先在 AstrBot 端核实配置，再勾选此项。',{...flag,required:true}],
],'astrbot');
section('model','MaiBot 服务','link',maibot,'maibot');
section('model','平台归档权限','users',[
  ['PLATFORM_INCLUDE_SUMMARY','允许向麦麦和 AstrBot 提交总结样本',false,'两平台共用。可能包含群成员昵称与历史原文，须单独获得授权。',flag],
]);
section('model','通用参数','sliders',[
  ['MODEL_TIMEOUT_MS','请求超时',180000,'单次请求的最长等待时间。',{type:'int',min:1,max:2147483647,unit:'毫秒'}],
  ['SYSTEM_PROMPT','系统提示词','你是微信聊天助手，请自然、简明地回答。','用于 OpenAI 兼容、DSH 和 AGY。请勿填入凭据。',{type:'prompt',wide:true,maxLength:16384}],
]);
