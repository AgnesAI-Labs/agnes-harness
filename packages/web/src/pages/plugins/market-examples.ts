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
    'official:@agnes/fusion-x',
    {
      icon: 'code',
      zh: ['为这个会话搭配规划模型和执行模型', '双模型', '会话分工'],
      en: ['Pair a planner and a worker for this session', 'Two models', 'Session roles'],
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
    'official:@agnes/interaction-ui',
    {
      icon: 'message-square',
      zh: ['开始处理前，先让我确认文件范围', '范围选择', '确认操作'],
      en: ['Let me confirm the file scope before starting', 'File scope', 'Confirmation'],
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
    'official:@agnes/judgment',
    {
      icon: 'code',
      zh: ['检查提前收工提醒需要哪些设置', '判断规则', '配置检查'],
      en: ['Check the settings for early finish detection', 'Rules', 'Setup checks'],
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
    'official:@agnes/mcp-helper',
    {
      icon: 'globe',
      zh: ['帮我检查接入 MCP 服务需要哪些参数', '服务地址', '连接配置'],
      en: ['What settings do I need to connect this MCP server?', 'Endpoint', 'Settings'],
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
    'official:@agnes/plugin-helper',
    {
      icon: 'code',
      zh: ['为这个插件补充测试，准备评审材料', '插件源码', '测试与评审'],
      en: ['Add plugin tests and prepare a review summary', 'Source code', 'Review notes'],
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
    'official:@agnes/superagent',
    {
      icon: 'code',
      zh: ['梳理这个仓库里的需求，拟一份工单', '仓库需求', '工单草案'],
      en: ['Draft an issue from this repository request', 'Request', 'Issue draft'],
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
