import type { IconName } from '@agnes/web-ui'

type Phrase = readonly [prompt: string, input: string, goal: string]
export type Scenario = { icon: IconName; zh: Phrase; en: Phrase }
// Illustrative requests, never generated results. Keys include the catalog source.
export const scenarios = new Map<string, Scenario>([
  [
    'official:@agnes/conversation-ui',
    {
      icon: 'message-square',
      zh: ['整理这次讨论，列出还没决定的事', '对话记录', '待确认清单'],
      en: ['List open decisions from this discussion', 'Chat history', 'Open decisions'],
    },
  ],
  [
    'official:@agnes/deliverables-ui',
    {
      icon: 'file-text',
      zh: ['找到这次生成的报告，查看历史版本', '交付物', '版本记录'],
      en: ['Find the report and review its earlier versions', 'Deliverables', 'File history'],
    },
  ],
  [
    'official:@agnes/document-reader',
    {
      icon: 'file-text',
      zh: ['读一下这份说明书，整理安装步骤', '说明书', '安装步骤'],
      en: ['Read this manual and summarize the setup steps', 'Manual', 'Setup steps'],
    },
  ],
  [
    'community:@yuzigewmy/channel-dingtalk',
    {
      icon: 'send',
      zh: ['如何用钉钉私聊绑定工作台会话？', '钉钉 Stream', '私聊绑定'],
      en: ['How do I link a DingTalk chat to my session?', 'DingTalk Stream', 'Chat link'],
    },
  ],
  [
    'official:@agnes/fusion-x',
    {
      icon: 'code',
      zh: ['为这个会话搭配规划模型和执行模型', '双模型', '会话分工'],
      en: ['Pair a planner and a worker for this session', 'Two models', 'Session roles'],
    },
  ],
  [
    'community:@yuzigewmy/channel-feishu',
    {
      icon: 'send',
      zh: ['怎样扫码把飞书接入当前会话？', '飞书扫码', '绑定会话'],
      en: ['How can I link Feishu to this session by QR code?', 'Feishu QR', 'Session link'],
    },
  ],
  [
    'official:@agnes/goal-ui',
    {
      icon: 'message-square',
      zh: ['把上线检查设为目标，跟踪完成进度', '任务目标', '进度跟踪'],
      en: ['Track release checks as a session goal', 'Goal', 'Progress'],
    },
  ],
  [
    'community:@yuzigewmy/channel-wechat',
    {
      icon: 'send',
      zh: ['绑定个人微信后，怎么接收文件？', '微信扫码', '附件收发'],
      en: ['How do I receive files after linking WeChat?', 'WeChat QR', 'Attachments'],
    },
  ],
  [
    'official:@agnes/interaction-ui',
    {
      icon: 'message-square',
      zh: ['开始处理前，先让我确认文件范围', '范围选择', '确认操作'],
      en: ['Let me confirm the file scope before starting', 'File scope', 'Confirmation'],
    },
  ],
  [
    'community:@wblxr408/engineering-memory',
    {
      icon: 'file-text',
      zh: ['查找上次迁移的决策笔记，附原文', '工程知识库', '原文引用'],
      en: ['Find our migration decision and cite the note', 'Knowledge base', 'Citations'],
    },
  ],
  [
    'official:@agnes/jev-loop',
    {
      icon: 'code',
      zh: ['如何配置负责选择下一步的模型？', '模型路由', '步骤决策'],
      en: ['How do I configure a model to choose each step?', 'Model route', 'Next step'],
    },
  ],
  [
    'community:@wblxr408/startup-animation',
    {
      icon: 'sparkles',
      zh: ['使用开场动画前，先检查需要哪些组件', '启动配置', '组件清单'],
      en: ['Check the requirements for startup animation', 'Startup', 'Prerequisites'],
    },
  ],
  [
    'official:@agnes/judgment',
    {
      icon: 'code',
      zh: ['检查提前收工提醒需要哪些设置', '判断规则', '配置检查'],
      en: ['Check the settings for early finish detection', 'Rules', 'Setup checks'],
    },
  ],
  [
    'community:@wblxr408/knowledge-graph',
    {
      icon: 'globe',
      zh: ['梳理启用知识图谱所需的组件和授权', '图谱配置', '运行条件'],
      en: ['List requirements for the knowledge graph', 'Graph setup', 'Requirements'],
    },
  ],
  [
    'official:@agnes/knowledge',
    {
      icon: 'file-text',
      zh: ['从项目笔记里找接口约定，注明出处', '项目笔记', '引用来源'],
      en: ['Find the API rules in our notes and cite them', 'Notes', 'Sources'],
    },
  ],
  [
    'community:@wblxr408/qualitative-research',
    {
      icon: 'message-square',
      zh: ['分析访谈主题前，需要配置哪些组件？', '访谈分析', '准备清单'],
      en: ['What do I need before analyzing interviews?', 'Interviews', 'Setup checklist'],
    },
  ],
  [
    'official:@agnes/mcp-helper',
    {
      icon: 'globe',
      zh: ['帮我检查接入 MCP 服务需要哪些参数', '服务地址', '连接配置'],
      en: ['What settings do I need to connect this MCP server?', 'Endpoint', 'Settings'],
    },
  ],
  [
    'community:@wblxr408/mountain-gate',
    {
      icon: 'sparkles',
      zh: ['检查山水入户的运行组件和授权要求', '场景配置', '运行条件'],
      en: ['Check the scene prerequisites and permissions', 'Scene setup', 'Requirements'],
    },
  ],
  [
    'official:@agnes/navigation-ui',
    {
      icon: 'message-square',
      zh: ['怎样在工作台里切换项目和会话？', '项目列表', '会话导航'],
      en: ['How do I switch projects and sessions?', 'Projects', 'Navigation'],
    },
  ],
  [
    'community:@wblxr408/messy-etl',
    {
      icon: 'file-text',
      zh: ['清洗订单表，列出需要人工复核的行', '订单.csv', '待复核记录'],
      en: ['Clean the orders and flag rows for review', 'Orders.csv', 'Review queue'],
    },
  ],
  [
    'official:@agnes/plugin-helper',
    {
      icon: 'code',
      zh: ['为这个插件补充测试，准备评审材料', '插件源码', '测试与评审'],
      en: ['Add plugin tests and prepare a review summary', 'Source code', 'Review notes'],
    },
  ],
  [
    'community:@wblxr408/career-map',
    {
      icon: 'globe',
      zh: ['帮我找数据分析路线的前置知识', '学习主题', '前置知识'],
      en: ['Find the prerequisites for the data analysis track', 'Topic', 'Prerequisites'],
    },
  ],
  [
    'official:@agnes/skill-helper',
    {
      icon: 'sparkles',
      zh: ['把周报整理流程写成可复用的技能', '周报流程', '技能草稿'],
      en: ['Turn my weekly report process into a skill', 'Workflow', 'Skill draft'],
    },
  ],
  [
    'community:@wblxr408/adrs',
    {
      icon: 'globe',
      zh: ['查一下给定研究任务的进度和引用', '研究任务', '报告与证据'],
      en: ['Check the status and citations of this research task', 'Research', 'Evidence'],
    },
  ],
  [
    'official:@agnes/superagent',
    {
      icon: 'code',
      zh: ['梳理这个仓库里的需求，拟一份工单', '仓库需求', '工单草案'],
      en: ['Draft an issue from this repository request', 'Request', 'Issue draft'],
    },
  ],
  [
    'community:@wblxr408/contextrail',
    {
      icon: 'file-text',
      zh: ['回看上次交接，找出后来修正的结论', '交接记录', '最新更正'],
      en: ['Find corrections made after the last handoff', 'Handoff', 'Corrections'],
    },
  ],
  [
    'community:@wblxr408/submitflow',
    {
      icon: 'file-text',
      zh: ['按时间线复盘这周的岗位投递进展', '投递记录', '每周回顾'],
      en: ['Summarize this week’s applications by date', 'Applications', 'Weekly review'],
    },
  ],
  [
    'community:@wblxr408/field-distiller',
    {
      icon: 'code',
      zh: ['从排障记录里提炼一份可复用的技能', '排障记录', 'SKILL.md'],
      en: ['Turn this debugging trace into a draft skill', 'Trace', 'SKILL.md'],
    },
  ],
  [
    'community:@wblxr408/research-workflows',
    {
      icon: 'globe',
      zh: ['逐项核对答辩稿里的图表和原始证据', '答辩稿', '证据核对'],
      en: ['Check each defense slide against its evidence', 'Slides', 'Evidence check'],
    },
  ],
  [
    'community:@wblxr408/learning-card-workflow',
    {
      icon: 'sparkles',
      zh: ['把这个公式讲清楚，再出一道自测题', '公式', '学习卡片'],
      en: ['Explain this formula and add a practice question', 'Formula', 'Study card'],
    },
  ],
  [
    'community:@wblxr408/delivery-workflows',
    {
      icon: 'sparkles',
      zh: ['参考这个项目，整理一套可交付的技能', '参考项目', '技能包'],
      en: ['Prepare a skill package based on this project', 'Project', 'Skill package'],
    },
  ],
  [
    'community:@wblxr408/bughunter-code-review',
    {
      icon: 'code',
      zh: ['审查这次改动，标出风险和修复建议', '本地补丁', '审查清单'],
      en: ['Review this patch for risks and suggest fixes', 'Local patch', 'Review notes'],
    },
  ],
  [
    'community:@wblxr408/artex-evidence-review',
    {
      icon: 'code',
      zh: ['把整改记录与修复证据逐项对应', '整改记录', '验证清单'],
      en: ['Match each remediation to its evidence', 'Remediation', 'Verification'],
    },
  ],
  [
    'community:@wblxr408/video-editing-studio',
    {
      icon: 'sparkles',
      zh: ['开启剪辑工作台前，先核对运行组件', '剪辑配置', '组件检查'],
      en: ['Check the components needed for video editing', 'Video setup', 'Components'],
    },
  ],
  [
    'community:@yuhe520521/reactive-resume',
    {
      icon: 'file-text',
      zh: ['如何连接我的 Reactive Resume 服务？', '简历服务', 'MCP 配置'],
      en: ['How can I connect to Reactive Resume?', 'Resume service', 'MCP setup'],
    },
  ],
  [
    'community:@bencibr/bugx',
    {
      icon: 'code',
      zh: ['检查这次代码变更，列出缺失的测试', '改动文件', '测试建议'],
      en: ['Review these code changes for missing tests', 'Changes', 'Test ideas'],
    },
  ],
  [
    'community:@gulimaoxkxin/clipnote',
    {
      icon: 'file-text',
      zh: ['查找和项目启动会相关的便签', '搜索关键词', '匹配便签'],
      en: ['Find notes related to the kickoff meeting', 'Keywords', 'Notes'],
    },
  ],
  [
    'community:@agh/posttrain-plugin',
    {
      icon: 'code',
      zh: ['读一下微调日志，比较两次评测的结果', '训练日志', '评测对比'],
      en: ['Compare two evaluations using training logs', 'Training logs', 'Comparison'],
    },
  ],
  [
    'community:@tencentcloud/tmeet',
    {
      icon: 'message-square',
      zh: ['列出今天的腾讯会议和可用录制', '会议日程', '录制列表'],
      en: ['List today’s Tencent meetings and recordings', 'Meetings', 'Recordings'],
    },
  ],
  [
    'community:@mnemon-dev/agh-mnemon',
    {
      icon: 'globe',
      zh: ['回忆上次选型，找出相关的决策记录', '历史记忆', '关联决策'],
      en: ['Recall related decisions from our last review', 'Memory', 'Decisions'],
    },
  ],
  [
    'community:@anysearch/anysearch-dsh',
    {
      icon: 'globe',
      zh: ['搜索开源图表库，整理官方文档链接', '网页搜索', '来源列表'],
      en: ['Find open source chart libraries and their docs', 'Web search', 'Sources'],
    },
  ],
  [
    'community:@open-pets/agent-events',
    {
      icon: 'message-square',
      zh: ['给等待确认的状态写一句简短口播', '等待授权', '口播短句'],
      en: ['Write a short spoken prompt for pending approval', 'Pending action', 'Voice line'],
    },
  ],
  [
    'community:bloomtutor-dsh',
    {
      icon: 'sparkles',
      zh: ['为我设计一节循序渐进的统计入门课', '学习目标', '分步课程'],
      en: ['Plan a step-by-step introduction to statistics', 'Learning goal', 'Lesson plan'],
    },
  ],
  [
    'community:huashu-excel',
    {
      icon: 'file-text',
      zh: ['核对本月销售表，标出金额不一致的行', '销售表.xlsx', '对账报告'],
      en: ['Reconcile this sales sheet and flag discrepancies', 'Sales.xlsx', 'Report'],
    },
  ],
  [
    'community:de-anthropocentric-research-engine',
    {
      icon: 'globe',
      zh: ['围绕这个研究主题，梳理可用的研究方法', '研究问题', '方法选择'],
      en: ['Identify research methods for this topic', 'Question', 'Methods'],
    },
  ],
  [
    'community:@wblxr408/desktop-pet',
    {
      icon: 'sparkles',
      zh: ['如何让桌宠跟随当前会话状态变化？', '会话状态', '桌宠动画'],
      en: ['How does the desktop pet follow session status?', 'Session state', 'Animation'],
    },
  ],
  [
    'community:@leozhang325/ddtcorex-maestro-skills',
    {
      icon: 'code',
      zh: ['先核对这个技能包提供了哪些技能', '技能包', '能力清单'],
      en: ['Check which skills this package provides', 'Package', 'Skills'],
    },
  ],
  [
    'community:@yuhe520521/connect-workbuddy',
    {
      icon: 'globe',
      zh: ['帮我核对连接 WorkBuddy 的前置条件', '连接说明', '准备清单'],
      en: ['Check the prerequisites for connecting WorkBuddy', 'Connection', 'Requirements'],
    },
  ],
  [
    'community:@yuzigewmy/channel-wecom',
    {
      icon: 'send',
      zh: ['企微扫码授权后，如何完成首次绑定？', '企业微信', '私聊绑定'],
      en: ['How do I finish linking WeCom after scanning?', 'WeCom', 'Chat link'],
    },
  ],
  [
    'community:@titanwings/distilly',
    {
      icon: 'file-text',
      zh: ['从访谈材料中提炼可复用的人物档案', '访谈材料', '人物档案'],
      en: ['Distill this interview into a reusable profile', 'Interview', 'Profile'],
    },
  ],
  [
    'community:@wxg-prc-cpg/browser-skill-agh-plugin',
    {
      icon: 'globe',
      zh: ['如何用浏览器技能完成页面操作？', '页面任务', '操作步骤'],
      en: ['How can I use the browser skill for this task?', 'Web task', 'Steps'],
    },
  ],
  [
    'community:@aerovato/operator-claude-code',
    {
      icon: 'file-text',
      zh: ['查看 Operator 记录的项目约定', '项目记忆', '协作约定'],
      en: ['Review the project conventions in Operator memory', 'Memory', 'Conventions'],
    },
  ],
  [
    'community:@lencx/minke-harness-overlay',
    {
      icon: 'globe',
      zh: ['搜索最近的开源数据库相关文章', 'RSS 检索', '文章列表'],
      en: ['Find recent articles about open source databases', 'RSS search', 'Articles'],
    },
  ],
  [
    'community:aegis',
    {
      icon: 'code',
      zh: ['为这个故障制定一份排查和复测计划', '故障描述', '排查计划'],
      en: ['Plan how to investigate and retest this bug', 'Bug report', 'Debug plan'],
    },
  ],
  [
    'community:@wxg-prc-cpg/agh-weknora',
    {
      icon: 'file-text',
      zh: ['根据知识库回答问题，附上参考段落', '知识库', '引文与回答'],
      en: ['Answer from WeKnora and cite relevant passages', 'Knowledge', 'Cited answer'],
    },
  ],
  [
    'community:@next-ai-drawio/agh-mcp-server',
    {
      icon: 'sparkles',
      zh: ['把订单处理流程画成可编辑的流程图', '流程描述', 'draw.io 图'],
      en: ['Draw an editable diagram of order processing', 'Workflow', 'draw.io'],
    },
  ],
  [
    'community:@agentmemory/agh',
    {
      icon: 'globe',
      zh: ['按时间线回顾项目决策，附上证据', '跨会话记忆', '决策时间线'],
      en: ['Build a timeline of project decisions with sources', 'Memory', 'Timeline'],
    },
  ],
  [
    'community:@wufangyong12138/eval-workbench',
    {
      icon: 'code',
      zh: ['准备一份对比两个模型的评测方案', '模型与题集', '评测计划'],
      en: ['Plan an evaluation comparing two models', 'Models', 'Test plan'],
    },
  ],
  [
    'community:@zhifangcloud/agh-cicd-plugin',
    {
      icon: 'code',
      zh: ['整理构建、测试和发布三个流水线阶段', '项目步骤', '流水线草稿'],
      en: ['Outline build, test and release pipeline stages', 'Stages', 'Pipeline'],
    },
  ],
  [
    'community:tydora',
    {
      icon: 'file-text',
      zh: ['列出笔记库中上周的会议记录', '笔记库', '会议笔记'],
      en: ['List last week’s meeting notes in this vault', 'Vault', 'Meeting notes'],
    },
  ],
  [
    'community:@agh-plugin-hub/registry',
    {
      icon: 'code',
      zh: ['检查这组插件的可用版本和依赖配置', '插件列表', '版本方案'],
      en: ['Check available versions for this plugin set', 'Plugins', 'Version plan'],
    },
  ],
  [
    'community:agh-startup-secret',
    {
      icon: 'sparkles',
      zh: ['如何预览启动序列并调整授权步骤？', '启动序列', '访问设置'],
      en: ['How do I preview startup and adjust access settings?', 'Startup', 'Access settings'],
    },
  ],
  [
    'community:agh-prompt-coach',
    {
      icon: 'message-square',
      zh: ['看看这段提示词哪里不够明确', '提示词草稿', '改写建议'],
      en: ['Check this prompt draft for unclear instructions', 'Prompt', 'Suggestions'],
    },
  ],
  [
    'community:agh-find-plugin',
    {
      icon: 'globe',
      zh: ['帮我找能处理 PDF 的社区插件', '任务要求', '候选插件'],
      en: ['Find community plugins that can handle PDFs', 'Task', 'Candidates'],
    },
  ],
  [
    'community:agh-xdpool',
    {
      icon: 'globe',
      zh: ['查看已配置模型池支持的模型线路', '厂商注册表', '模型线路'],
      en: ['List model routes in the configured pool', 'Providers', 'Model routes'],
    },
  ],
  [
    'community:@aerovato/operator-codex',
    {
      icon: 'file-text',
      zh: ['检查本次会话加载的项目记忆', '项目记忆', '会话上下文'],
      en: ['Review project memory loaded for this session', 'Memory', 'Context'],
    },
  ],
  [
    'community:@omagents/omagents-codex',
    {
      icon: 'sparkles',
      zh: ['列出适合代码复核的内置技能', '技能目录', '审查技能'],
      en: ['List bundled skills suited to code review', 'Catalog', 'Review skills'],
    },
  ],
  [
    'community:awesome-gaussian-skills',
    {
      icon: 'globe',
      zh: ['整理学习高斯泼溅的研究路线', '3D 场景', '研究路线'],
      en: ['Plan a learning path for Gaussian splatting', '3D scene', 'Research path'],
    },
  ],
  [
    'community:@yuzigewmy/skypilot',
    {
      icon: 'message-square',
      zh: ['如何用语音询问当前屏幕上的内容？', '语音提问', '屏幕解读'],
      en: ['How do I ask about my screen by voice?', 'Voice question', 'Screen context'],
    },
  ],
  [
    'community:@agh/paa-plugin',
    {
      icon: 'code',
      zh: ['对比两组 SGLang 启动参数的吞吐量', '基线数据', '性能对比'],
      en: ['Compare throughput across two SGLang setups', 'Baseline', 'Throughput'],
    },
  ],
  [
    'channels',
    {
      icon: 'send',
      zh: ['选好消息渠道，逐一核对接入权限', '渠道选择', '权限检查'],
      en: ['Check connection permissions for each channel', 'Channels', 'Permissions'],
    },
  ],
])

export const setupExample: Scenario = {
  icon: 'message-square',
  zh: ['使用这个插件前，需要做哪些准备？', '插件说明', '使用条件'],
  en: ['What do I need before using this plugin?', 'Plugin guide', 'Prerequisites'],
}
