#!/usr/bin/env node
// One layout and two language dictionaries own the animated README architecture illustrations.
// The SVG animates with CSS and SMIL only (no script), so it plays inside an <img> on GitHub and
// stops under prefers-reduced-motion. Every element is in place on the first frame, so the diagram
// stays complete wherever the animation clock does not run; motion only adds flow and highlights.
// An animated SVG image is re-rasterized whole on every frame, so glows are layered strokes and
// halos rather than blur filters, which stall the browser at this size.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const check = process.argv.includes('--check')
const W = 1200
// The core modules made the runtime panel RT taller and the plugins panel AP taller; everything
// below each panel moves down by the same amount.
const RT = 268
const AP = 76
const H = 1400 + RT + AP
const c = {
  text: '#eef1ff',
  muted: '#9aa6d8',
  faint: '#6f7bb3',
  line: 'rgba(132,150,255,0.30)',
  panel: 'rgba(255,255,255,0.035)',
  blue: '#7c8cff',
  cyan: '#38d6ff',
  violet: '#b49bff',
  green: '#34d399',
  amber: '#fbbf24',
}
const tint = { blue: '124,140,255', cyan: '56,214,255', green: '52,211,153', violet: '180,155,255' }

const translations = {
  en: {
    title: 'Agnes Harness',
    subtitle: 'One execution foundation for field delivery and the physical world',
    roles: [
      ['LLM', 'Brain', 'Reasoning and actions', 'Via AI providers'],
      ['Sys1', 'Cerebellum', 'Structured judgments', 'Default judgment model'],
      ['Harness', 'Memory', 'State, history, methods', 'Sessions, records, Skills'],
      ['MHS', 'Body', 'Physical devices', 'Devices via AgnesHub'],
    ],
    server: 'APP SERVER',
    serverDetail: 'Shared sessions · task submission · event streaming · approval routing',
    clients: ['Web workbench', 'CLI / TUI', 'IDE · ACP', 'SDK / API'],
    runtime: 'AGENT RUNTIME',
    runtimeDetail: 'Host assembles capabilities; Core advances each task inside the worker',
    llm: ['Model reasoning', 'LLM via AI providers'],
    loop: ['AGENT LOOP', 'until the task is done'],
    steps: ['Reason', 'Act', 'Call tool', 'Result', 'Continue'],
    judgment: ['Sys1 judgment', 'Advises, never authorizes'],
    improve: ['Improvement loop', 'RSI: review & learn'],
    memory: 'HARNESS MEMORY',
    memoryLayers: ['Sessions', 'Task state', 'Event records', 'Skills'],
    turn: ['EVERY TURN', 'Acts on each turn of the loop: shapes the model request, splits large work'],
    turnModules: [
      ['Context assembly', 'Rules, tools and messages per request', 'A stable prefix keeps the cache hot'],
      ['Context compaction', 'Older turns become a summary', 'Recent turns and records stay intact'],
      ['Subagents', 'fork · spawn · role delegation', 'Own context; results return to parent'],
    ],
    learn: ['ACROSS SESSIONS', 'What is learned settles into Harness memory and returns later'],
    learnModules: [
      ['Memory', 'Markdown files people read and edit', 'Loaded each turn; writes can ask first'],
      [
        'Retrieval & knowledge',
        'Keyword-first search, optional vectors',
        'Claims carry evidence and corrections',
      ],
      ['Task lessons · RSI', 'Background review distils lessons', 'Validated lessons reach later sessions'],
    ],
    governance: ['CONTROLLED EXECUTION', 'Tool approvals · command sandbox', 'Execution policy · recovery'],
    observability: [
      'OBSERVABILITY',
      'One event record feeds three separate channels',
      'Export · usage · trace sharing; sending out is opt-in',
    ],
    plugins: 'PLUGINS · CORDIS',
    pluginsDetail:
      'Everything as plug-ins: package trust, dependencies and lifecycle; an update reloads only what changed',
    modules: [
      ['Tools & services', 'Backend plugins'],
      ['Data & knowledge', 'MCP connections'],
      ['Methods & workflows', 'Skills · hooks'],
      ['Role workbenches', 'Web panels'],
    ],
    app: ['APPLICATIONS · ROUTER-WORKER', 'Superagent: called on GitHub or Feishu, one session per ticket'],
    appChain: ['GitHub / Feishu', 'Router', 'Worker session'],
    fde: ['FDE · ENTERPRISE DELIVERY', 'Compose plugins into a customer-specific agent'],
    fdeItems: ['Knowledge base', 'Database', 'Business systems', 'Domain software'],
    fdeNote: 'Connectors are built and validated per site',
    mhs: ['MHS · PHYSICAL WORLD', 'Devices speak MHS and MOS'],
    mhsChain: ['AgnesHub', 'Controller'],
    devices: ['Microscope', 'Robotic arm', 'Liquid handler'],
    mhsNote: 'Illustrative devices · interlocks and e-stops stay on devices',
    footer:
      'FDE delivers at enterprise sites. MHS connects the physical world. Both run on the same foundation.',
    description:
      'Animated AGH architecture with LLM reasoning, Agnes Sys1 judgment, Harness memory and MHS devices connected through AgnesHub. Clients reach the App Server. The Agent Runtime runs the agent loop, with Sys1 judgment and the RSI improvement loop beside it. Context assembly, context compaction and subagents act on every turn. Memory, retrieval and knowledge, and task lessons carry what was learned into later sessions. Controlled execution and observability apply throughout. Plugins extend the runtime, and the Router-Worker application is built from them. The same foundation supports enterprise FDE delivery and device integration.',
  },
  'zh-CN': {
    title: 'Agnes Harness',
    subtitle: '一套执行底座，连接企业现场与物理世界',
    roles: [
      ['LLM', '大脑', '理解、推理与动作建议', '经 AI Provider 接入'],
      ['Sys1', '小脑', '结构化判断', '默认判断模型'],
      ['Harness', '记忆', '状态、历史与可复用方法', '会话、执行记录、Skills'],
      ['MHS', '身体', '连接物理设备的能力', '经 AgnesHub 接入设备'],
    ],
    server: 'APP SERVER · 统一接入',
    serverDetail: '共享会话 · 任务提交 · 事件推送 · 审批路由',
    clients: ['Web 工作台', 'CLI / TUI', 'IDE · ACP', 'SDK / API'],
    runtime: 'AGENT RUNTIME · 执行底座',
    runtimeDetail: 'Host 装配能力，Core 在 worker 内持续推进任务',
    llm: ['模型推理', '经 AI Provider 接入 LLM'],
    loop: ['AGENT LOOP', '循环推进，直到完成'],
    steps: ['推理', '决定动作', '调用工具', '返回结果', '继续 / 完成'],
    judgment: ['Sys1 判断', '旁路判断，只提醒不授权'],
    improve: ['RSI 改进循环', '后台复盘，写回经验'],
    memory: 'HARNESS 记忆',
    memoryLayers: ['会话', '任务状态', '事件记录', 'Skills'],
    turn: ['EVERY TURN · 一轮任务', '作用于循环的每一轮：管住发给模型的内容，拆开大任务'],
    turnModules: [
      ['上下文组装', '每次请求前重新拼装：规则、工具、消息', '前缀保持稳定，提示缓存持续命中'],
      ['上下文压缩', '窗口将满时，较早对话换成摘要', '近期原文保留，原始记录不丢'],
      ['子智能体', 'fork · spawn · 角色，三种方式派出', '独立上下文，结果由系统带回'],
    ],
    learn: ['ACROSS SESSIONS · 越用越懂', '学到的沉淀进 Harness 记忆，带进之后的会话'],
    learnModules: [
      ['记忆', '用户能读能改的 Markdown 文件', '每轮带入上下文，写入可设审批'],
      ['检索与知识', '关键词为主、向量可选的检索内核', '知识库的论断带证据、可更正'],
      ['任务经验 · RSI', '后台复盘会话，提炼经验条目', '校验通过后带进之后的会话'],
    ],
    governance: ['受控执行', '工具审批 · 命令沙箱', '执行策略 · 中断恢复'],
    observability: [
      '可观测',
      '一份事件记录，三条互不借道的通道',
      '导出 · 用量汇总 · 轨迹分享，外发须明确同意',
    ],
    plugins: 'PLUGINS · 插件体系',
    pluginsDetail: '一切皆插件：包信任、依赖与生命周期；更新只重载变化的插件，进行中的会话不中断',
    modules: [
      ['工具与业务服务', '后端插件'],
      ['数据与知识', 'MCP 连接'],
      ['方法与流程', 'Skills · hooks'],
      ['岗位工作台', 'Web 面板'],
    ],
    app: ['上层应用 · ROUTER-WORKER', 'Superagent 插件：GitHub / 飞书点名派活，一张工单一个会话'],
    appChain: ['GitHub / 飞书', 'Router 决定', 'Worker 会话'],
    fde: ['FDE · 企业现场交付', '组合插件，构建客户专属 Agent'],
    fdeItems: ['知识库', '数据库', '业务系统', '领域软件'],
    fdeNote: '具体连接器按现场开发与验证',
    mhs: ['MHS · 物理世界', '设备通过 MHS 与 MOS 接入'],
    mhsChain: ['AgnesHub', '设备控制器'],
    devices: ['显微镜', '机械臂', '移液工作站'],
    mhsNote: '设备仅为示意 · 互锁与急停由设备负责',
    footer: 'FDE 服务企业现场，MHS 连接物理世界；两者运行在同一套底座上。',
    description:
      'AGH 架构动画展示 LLM 推理、Agnes Sys1 判断、Harness 记忆与通过 AgnesHub 接入的 MHS 设备。客户端经 App Server 接入，运行时负责推进 Agent 循环，Sys1 判断与 RSI 改进循环在一旁运行。上下文组装、上下文压缩与子智能体作用于每一轮；记忆、检索与知识、任务经验把学到的内容带进之后的会话；受控执行与可观测贯穿全程。插件扩展运行时，Router-Worker 应用由插件构成。同一套底座支撑企业 FDE 交付与设备接入。',
  },
}

// 24-unit line icons, drawn for this illustration.
const icons = {
  globe: '<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
  terminal: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 10l3 2.5L7 15M12 15h5"/>',
  code: '<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
  cloud: '<path d="M7 18h10a4 4 0 0 0 .4-8A5.5 5.5 0 0 0 6.6 9.5 4.3 4.3 0 0 0 7 18z"/>',
  brain:
    '<path d="M12 5.5a3 3 0 0 0-5.6 1.2A3.2 3.2 0 0 0 4.6 12a3.3 3.3 0 0 0 2.3 5 3 3 0 0 0 5.1 1.4z"/>' +
    '<path d="M12 5.5a3 3 0 0 1 5.6 1.2 3.2 3.2 0 0 1 1.8 5.3 3.3 3.3 0 0 1-2.3 5A3 3 0 0 1 12 18.4"/>' +
    '<path d="M8.5 10.5c1 .3 1.8 1 2 2M15.5 10.5c-1 .3-1.8 1-2 2"/>',
  nodes:
    '<circle cx="6" cy="7" r="2.2"/><circle cx="18" cy="7" r="2.2"/><circle cx="12" cy="18" r="2.2"/>' +
    '<circle cx="12" cy="11" r="1.4"/><path d="M8 7.6l2.8 2.6M16 7.6l-2.8 2.6M12 12.4v3.4"/>',
  stack:
    '<ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6"/>' +
    '<path d="M5 12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6"/>',
  arm:
    '<path d="M4 20h9M8.5 20v-6l6-5 4 2"/><circle cx="8.5" cy="14" r="1.6"/><circle cx="14.5" cy="9" r="1.6"/>' +
    '<path d="M18.5 11v2.5"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18 16v4M16 18h4"/>',
  doc: '<rect x="5.5" y="3.5" width="13" height="17" rx="2"/><path d="M9 9h6M9 12.5h6M9 16h4"/>',
  wrench:
    '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.4-.6-.6-2.4z"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.8 2.8L16.2 9"/>',
  loop: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.8 4.5v3.6h-3.6"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z"/><path d="M9 12l2.2 2.2L15.5 10"/>',
  briefcase: '<rect x="3.5" y="7.5" width="17" height="12" rx="2"/><path d="M9 7.5V5.5h6v2M3.5 12.5h17"/>',
  book:
    '<path d="M4 5h5.5A2.5 2.5 0 0 1 12 7.5V20a2 2 0 0 0-2-2H4z"/>' +
    '<path d="M20 5h-5.5A2.5 2.5 0 0 0 12 7.5V20a2 2 0 0 1 2-2h6z"/>',
  flow:
    '<rect x="3.5" y="4" width="7" height="5" rx="1.2"/><rect x="13.5" y="15" width="7" height="5" rx="1.2"/>' +
    '<path d="M7 9v3.5a2 2 0 0 0 2 2h4.5"/>',
  layout: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M9.5 4v16M9.5 10h11"/>',
  database: '<ellipse cx="12" cy="6" rx="7" ry="2.6"/><path d="M5 6v12c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6"/>',
  building: '<rect x="4" y="4" width="10" height="16" rx="1"/><path d="M14 10h6v10h-6M7 8h4M7 12h4M7 16h4"/>',
  chip:
    '<rect x="7" y="7" width="10" height="10" rx="1.6"/>' +
    '<path d="M10 4v3M14 4v3M10 17v3M14 17v3M4 10h3M4 14h3M17 10h3M17 14h3"/>',
  gauge: '<path d="M4.5 16a7.5 7.5 0 1 1 15 0"/><path d="M12 16l3.5-4.5"/><circle cx="12" cy="16" r="1.2"/>',
  microscope: '<path d="M9.5 3.5h4l-1 8h-2zM11.5 11.5v3M5 20h14M15.5 17.5a5 5 0 0 0-3-6"/>',
  assemble:
    '<rect x="4" y="4" width="16" height="4" rx="1.2"/><rect x="4" y="10" width="16" height="4" rx="1.2"/>' +
    '<rect x="4" y="16" width="10" height="4" rx="1.2"/>',
  compress: '<path d="M12 3v6M9.5 6.5L12 9l2.5-2.5M12 21v-6M9.5 17.5L12 15l2.5 2.5M5 12h14"/>',
  branch:
    '<circle cx="12" cy="5" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="19" r="2.2"/>' +
    '<path d="M12 7.2V10M12 10c0 3.4-6 2.6-6 6.8M12 10c0 3.4 6 2.6 6 6.8"/>',
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="M15 15l5 5M8 10.5h5M10.5 8v5"/>',
  cycle:
    '<path d="M5 9.5a7.5 7.5 0 0 1 13.4-2.7M19 14.5a7.5 7.5 0 0 1-13.4 2.7"/>' +
    '<path d="M18.8 3v3.8H15M5.2 21v-3.8H9"/>',
  activity: '<path d="M3 12h4l2.5-6.5 4 13L16 12h5"/>',
  apps:
    '<rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/>' +
    '<rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/>',
  chat: '<path d="M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"/>',
  split: '<path d="M3.5 12H9M9 12c4 0 3-6 7-6h4.5M9 12c4 0 3 6 7 6h4.5M18.5 4l2 2-2 2M18.5 16l2 2-2 2"/>',
  flask:
    '<path d="M9.5 3.5h5M10.5 3.5v6l-5 8.8a1.6 1.6 0 0 0 1.4 2.2h10.2a1.6 1.6 0 0 0 1.4-2.2l-5-8.8v-6"/>' +
    '<path d="M7.6 15h8.8"/>',
}

const esc = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const style = [
  '.beat{opacity:0;animation:beat 12s ease-in-out infinite}',
  '@keyframes beat{0%,100%{opacity:0}4%{opacity:1}13%{opacity:0}}',
  '.pulse{animation:pulse 2.6s ease-in-out infinite}',
  '@keyframes pulse{0%,100%{opacity:.35}50%{opacity:.9}}',
  '.march{animation:march 1.4s linear infinite}',
  '@keyframes march{to{stroke-dashoffset:-28}}',
  '.spin{transform-box:fill-box;transform-origin:center;animation:spin 9s linear infinite}',
  '@keyframes spin{to{transform:rotate(360deg)}}',
  '.comet{animation:comet 6s linear infinite}',
  '@keyframes comet{to{stroke-dashoffset:-628.3}}',
  '.sweep{animation:sweep 3.6s ease-in-out infinite}',
  '@keyframes sweep{0%{transform:translateX(-90px)}60%,100%{transform:translateX(330px)}}',
  '.pin{animation:pin 12s ease-in-out infinite}',
  '@keyframes pin{0%,46%,62%,100%{opacity:.35}50%{opacity:1}}',
  '@media (prefers-reduced-motion:reduce){*{animation:none!important}.motion{display:none}}',
].join('')

function render(t, lang) {
  const out = []
  const push = (...s) => out.push(...s)
  const text = (x, y, value, o = {}) =>
    push(
      `<text x="${x}" y="${y}" font-size="${o.size ?? 14}" font-weight="${o.weight ?? 400}" fill="${o.fill ?? c.text}"` +
        `${o.anchor ? ` text-anchor="${o.anchor}"` : ''}${o.ls ? ` letter-spacing="${o.ls}"` : ''}>${esc(value)}</text>`,
    )
  const icon = (name, cx, cy, size, color, sw = 1.8) =>
    push(
      `<g transform="translate(${cx - size / 2} ${cy - size / 2}) scale(${size / 24})" fill="none" stroke="${color}"` +
        ` stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</g>`,
    )
  const panel = (x, y, w, h, o = {}) =>
    push(
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${o.r ?? 18}" fill="${o.fill ?? c.panel}"` +
        ` stroke="${o.stroke ?? c.line}" stroke-width="${o.sw ?? 1.4}"` +
        `${o.dashed ? ' stroke-dasharray="8 6" class="march"' : ''}/>`,
    )
  // A highlight outline that lights up once per 12 s cycle, in story order.
  const beat = (x, y, w, h, color, delay, r = 18) =>
    push(
      `<g class="beat" style="animation-delay:${delay}s" fill="none" stroke="${color}">` +
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" stroke-width="9" stroke-opacity=".22"/>` +
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" stroke-width="2.4"/></g>`,
    )
  // A glowing particle travelling a path; hidden until it starts, so it never sits at the origin.
  const particle = (d, dur, begin, color, r = 4) =>
    push(
      `<g class="motion" fill="${color}" opacity="0"><circle r="${r * 2.6}" opacity=".22"/><circle r="${r}"/>` +
        `<animateMotion path="${d}" dur="${dur}s" begin="${begin}s" repeatCount="indefinite"/>` +
        `<animate attributeName="opacity" values="0;1;1;0" keyTimes="0;.12;.85;1" dur="${dur}s" begin="${begin}s"` +
        ' repeatCount="indefinite"/></g>',
    )
  const chip = (x, y, w, h, name, label, o = {}) => {
    const color = o.color ?? c.blue
    panel(x, y, w, h, {
      r: 12,
      fill: o.fill ?? 'rgba(124,140,255,0.08)',
      stroke: o.stroke ?? 'rgba(124,140,255,0.42)',
      dashed: o.dashed,
    })
    icon(name, x + 26, y + h / 2, 22, color)
    if (o.sub) {
      text(x + 48, y + h / 2 - 4, label, { size: 15, weight: 650 })
      text(x + 48, y + h / 2 + 15, o.sub, { size: 12, fill: c.muted })
    } else text(x + 48, y + h / 2 + 5, label, { size: o.size ?? 14.5, weight: 600 })
  }

  // A core module: icon, name and two lines saying what it does.
  const moduleCard = (x, y, w, name, [title, ...lines], rgb, color, caps = false) => {
    panel(x, y, w, 80, { r: 14, fill: `rgba(${rgb},0.07)`, stroke: `rgba(${rgb},0.45)` })
    push(
      `<circle cx="${x + 36}" cy="${y + 40}" r="20" fill="url(#core)" stroke="${color}" stroke-width="1.4"/>`,
    )
    icon(name, x + 36, y + 40, 22, color)
    text(
      x + 68,
      y + 30,
      title,
      caps ? { size: 13.5, weight: 800, fill: color, ls: 1.2 } : { size: 15.5, weight: 700 },
    )
    lines.forEach((line, i) => {
      text(x + 68, y + 50 + i * 17, line, { size: 12.5, fill: c.muted })
    })
  }
  // The name of a row of modules and what the row is for, led by the icon of the part it serves.
  const caption = (y, name, [label, detail], color) => {
    icon(name, 93, y - 4, 16, color)
    push(
      `<text x="110" y="${y}" font-size="12"><tspan font-weight="800" fill="${color}" letter-spacing="1.4">` +
        `${esc(label)}</tspan><tspan dx="12" fill="${c.muted}">${esc(detail)}</tspan></text>`,
    )
  }

  push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img"` +
      ` aria-labelledby="title description" xml:lang="${lang}">`,
    `<title id="title">${esc(`${t.title} — ${t.subtitle}`)}</title>`,
    `<desc id="description">${esc(t.description)}</desc>`,
    '<defs>' +
      '<radialGradient id="bg" cx="50%" cy="0%" r="95%"><stop offset="0" stop-color="#26307a"/>' +
      '<stop offset=".55" stop-color="#121a48"/><stop offset="1" stop-color="#0a0f2b"/></radialGradient>' +
      '<radialGradient id="halo"><stop offset="0" stop-color="#7c8cff" stop-opacity=".9"/>' +
      '<stop offset="1" stop-color="#7c8cff" stop-opacity="0"/></radialGradient>' +
      '<radialGradient id="core"><stop offset="0" stop-color="#2b3690"/><stop offset="1" stop-color="#151c52"/>' +
      '</radialGradient>' +
      '<linearGradient id="sweepGrad" x1="0" x2="1"><stop offset="0" stop-color="#38d6ff" stop-opacity="0"/>' +
      '<stop offset=".5" stop-color="#38d6ff" stop-opacity=".28"/>' +
      '<stop offset="1" stop-color="#38d6ff" stop-opacity="0"/></linearGradient>' +
      '<pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none"' +
      ' stroke="rgba(255,255,255,0.045)" stroke-width="1"/></pattern>' +
      '<clipPath id="memclip"><rect x="880" y="590" width="232" height="196" rx="10"/></clipPath>' +
      `<style>${style}</style>` +
      '</defs>',
    `<rect width="${W}" height="${H}" rx="24" fill="url(#bg)"/>`,
    `<rect width="${W}" height="${H}" rx="24" fill="url(#grid)"/>`,
    '<g font-family="Inter, -apple-system, Segoe UI, PingFang SC, Microsoft YaHei, Arial, sans-serif">',
  )

  // Header.
  text(60, 76, t.title, { size: 38, weight: 800 })
  text(60, 110, t.subtitle, { size: 17, fill: c.muted })

  // Four roles: brain, cerebellum, memory, body.
  const roleIcon = ['brain', 'nodes', 'stack', 'arm']
  const roleColor = [c.violet, c.amber, c.cyan, c.amber]
  const roleTint = ['180,155,255', '251,191,36', '56,214,255', '251,191,36']
  t.roles.forEach(([name, role, line, status], i) => {
    const x = 60 + i * 275
    panel(x, 148, 255, 104, { fill: `rgba(${roleTint[i]},0.07)`, stroke: `rgba(${roleTint[i]},0.55)` })
    push(
      `<circle cx="${x + 46}" cy="200" r="30" fill="url(#halo)" class="pulse"` +
        ` style="animation-delay:${i * 0.6}s"/>`,
      `<circle cx="${x + 46}" cy="200" r="24" fill="url(#core)" stroke="${roleColor[i]}" stroke-width="1.4"/>`,
    )
    icon(roleIcon[i], x + 46, 200, 26, roleColor[i])
    text(x + 86, 186, name, { size: 18, weight: 800 })
    // Bold 18 px Latin: about 13 px per capital and 10.5 px per lower-case letter.
    const nameWidth = [...name].reduce((w, ch) => w + (ch === ch.toUpperCase() ? 13 : 10.5), 0)
    text(x + 86 + nameWidth + 10, 186, role, { size: 15, weight: 600, fill: roleColor[i] })
    text(x + 86, 210, line, { size: 12.5, fill: c.muted })
    text(x + 86, 232, status, { size: 12, weight: 600, fill: roleColor[i] })
  })

  // App Server with its entry points.
  {
    panel(60, 284, 1080, 140)
    text(84, 316, t.server, { size: 14, weight: 800, fill: c.cyan, ls: 1.6 })
    text(84, 338, t.serverDetail, { size: 13, fill: c.muted })
    const clientIcons = ['globe', 'terminal', 'code', 'cloud']
    t.clients.forEach((label, i) => {
      chip(84 + i * 264, 356, 240, 48, clientIcons[i], label, { color: c.cyan })
    })
  }
  beat(84, 356, 1032, 48, c.cyan, 0, 12)

  // Flow from the App Server into the runtime.
  for (const x of [300, 600, 900]) {
    push(
      `<path d="M ${x} 424 V 470" stroke="rgba(56,214,255,0.35)" stroke-width="2" stroke-dasharray="3 5"/>`,
    )
    particle(`M ${x} 424 V 470`, 1.6, (x / 300) * 0.4, c.cyan, 3.6)
  }

  // Agent runtime: brain, loop, memory and controlled execution.
  {
    panel(60, 470, 1080, 440 + RT, { fill: 'rgba(124,140,255,0.05)', stroke: 'rgba(124,140,255,0.5)' })
    text(84, 502, t.runtime, { size: 14, weight: 800, fill: c.blue, ls: 1.6 })
    text(84, 524, t.runtimeDetail, { size: 13, fill: c.muted })

    // LLM brain card.
    panel(84, 556, 240, 236, { r: 16, fill: 'rgba(180,155,255,0.07)', stroke: 'rgba(180,155,255,0.45)' })
    push(
      '<circle cx="204" cy="642" r="58" fill="url(#halo)" class="pulse"/>',
      `<circle cx="204" cy="642" r="44" fill="url(#core)" stroke="${c.violet}" stroke-width="1.6"/>`,
    )
    icon('brain', 204, 642, 46, c.violet, 1.6)
    text(204, 728, t.llm[0], { size: 17, weight: 700, anchor: 'middle' })
    text(204, 752, t.llm[1], { size: 12.5, fill: c.muted, anchor: 'middle' })
    push('<path d="M 324 674 H 488" stroke="rgba(180,155,255,0.5)" stroke-width="2" stroke-dasharray="3 5"/>')

    // Agent loop ring.
    const cx = 600
    const cy = 680
    const r = 100
    push(
      `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="rgba(124,140,255,0.25)" stroke-width="2"/>`,
      `<g fill="none" stroke="${c.cyan}" stroke-linecap="round" stroke-dasharray="110 518.3"` +
        ` transform="rotate(-90 ${cx} ${cy})">` +
        `<circle cx="${cx}" cy="${cy}" r="${r}" stroke-width="10" stroke-opacity=".2" class="comet"/>` +
        `<circle cx="${cx}" cy="${cy}" r="${r}" stroke-width="3" class="comet"/></g>`,
      `<circle cx="${cx}" cy="${cy}" r="62" fill="url(#core)" stroke="rgba(124,140,255,0.4)"/>`,
    )
    text(cx, cy - 4, t.loop[0], { size: 14, weight: 800, anchor: 'middle', ls: 1.4 })
    text(cx, cy + 16, t.loop[1], { size: 11.5, fill: c.muted, anchor: 'middle' })
    const stepIcon = ['spark', 'doc', 'wrench', 'check', 'loop']
    const angles = [-90, -18, 54, 126, 198]
    const at = (deg) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)]
    const labelAt = [
      [at(-90)[0] + 30, at(-90)[1] + 5, 'start'],
      [at(-18)[0] + 30, at(-18)[1] + 5, 'start'],
      [at(54)[0] + 8, at(54)[1] + 42, 'middle'],
      [at(126)[0] - 8, at(126)[1] + 42, 'middle'],
      [at(198)[0] - 30, at(198)[1] + 5, 'end'],
    ]
    angles.forEach((deg, i) => {
      const [x, y] = at(deg)
      push(
        `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="21" fill="#18205a" stroke="${c.cyan}"` +
          ' stroke-width="1.6"/>',
      )
      icon(stepIcon[i], x, y, 22, c.cyan)
      const [lx, ly, anchor] = labelAt[i]
      text(lx.toFixed(1), ly.toFixed(1), t.steps[i], { size: 13.5, weight: 650, anchor })
    })
    particle(
      `M ${cx} ${cy - r} A ${r} ${r} 0 0 1 ${cx} ${cy + r} A ${r} ${r} 0 0 1 ${cx} ${cy - r}`,
      6,
      0,
      '#ffffff',
      4.5,
    )

    // Sys1 provides structured judgment alongside the loop.
    push(
      `<circle cx="806" cy="590" r="27" fill="rgba(251,191,36,0.08)" stroke="${c.amber}" stroke-width="1.6"` +
        ' stroke-dasharray="4 5" class="spin"/>',
    )
    icon('nodes', 806, 590, 24, c.amber)
    text(806, 528, t.judgment[0], { size: 12, weight: 600, fill: c.amber, anchor: 'middle' })
    text(806, 544, t.judgment[1], { size: 11.5, fill: c.muted, anchor: 'middle' })
    push(
      `<path d="M 784 606 L 716 636" stroke="${c.amber}" stroke-width="1.6" stroke-dasharray="4 5" class="march"` +
        ' fill="none"/>',
    )

    // RSI reviews finished turns in the background and writes lessons back into Harness memory.
    push(
      `<circle cx="806" cy="776" r="27" fill="rgba(56,214,255,0.08)" stroke="${c.cyan}" stroke-width="1.6"` +
        ' stroke-dasharray="4 5" class="spin"/>',
    )
    icon('cycle', 806, 776, 24, c.cyan)
    text(806, 722, t.improve[0], { size: 12, weight: 600, fill: c.cyan, anchor: 'middle' })
    text(806, 738, t.improve[1], { size: 11.5, fill: c.muted, anchor: 'middle' })
    push(
      `<path d="M 694 743 L 780 768" stroke="${c.cyan}" stroke-width="1.6" stroke-dasharray="4 5" class="march"` +
        ' fill="none"/>',
      `<path d="M 833 772 L 868 764" stroke="${c.cyan}" stroke-width="1.6" stroke-dasharray="4 5" class="march"` +
        ' fill="none"/>',
    )
    particle('M 694 743 L 806 776 L 868 764', 2.8, 1.2, c.cyan, 3.2)

    // Harness memory stack.
    panel(868, 556, 248, 236, { r: 16, fill: 'rgba(56,214,255,0.06)', stroke: 'rgba(56,214,255,0.45)' })
    icon('stack', 896, 578, 22, c.cyan)
    text(916, 584, t.memory, { size: 13, weight: 800, fill: c.cyan, ls: 1.2 })
    t.memoryLayers.forEach((label, i) => {
      const y = 600 + i * 46
      panel(888, y, 216, 38, { r: 10, fill: 'rgba(56,214,255,0.08)', stroke: 'rgba(56,214,255,0.35)' })
      push(
        `<circle cx="906" cy="${y + 19}" r="4" fill="${c.cyan}" class="pulse" style="animation-delay:${i * 0.4}s"/>`,
      )
      text(922, y + 24, label, { size: 14, weight: 600 })
    })
    push(
      '<g clip-path="url(#memclip)"><rect class="sweep" x="880" y="590" width="90" height="196"' +
        ' fill="url(#sweepGrad)"/></g>',
      '<path d="M 712 680 H 868" stroke="rgba(56,214,255,0.5)" stroke-width="2" stroke-dasharray="3 5"/>',
    )

    // Core modules that act on every turn of the loop.
    caption(836, 'loop', t.turn, c.blue)
    const turnIcons = ['assemble', 'compress', 'branch']
    t.turnModules.forEach((lines, i) => {
      moduleCard(84 + i * 348, 848, 336, turnIcons[i], lines, tint.blue, c.blue)
    })

    // Core modules that carry what was learned into later sessions.
    caption(958, 'stack', t.learn, c.cyan)
    const learnIcons = ['doc', 'search', 'cycle']
    t.learnModules.forEach((lines, i) => {
      moduleCard(84 + i * 348, 970, 336, learnIcons[i], lines, tint.cyan, c.cyan)
    })

    // Controlled execution and observability apply on every path.
    moduleCard(84, 1074, 510, 'shield', t.governance, tint.green, c.green, true)
    moduleCard(606, 1074, 510, 'activity', t.observability, tint.violet, c.violet, true)
  }
  beat(84, 556, 240, 236, c.violet, 2.2, 16)
  beat(868, 556, 248, 236, c.cyan, 3, 16)
  beat(84, 848, 1032, 80, c.blue, 3.8, 14)
  beat(84, 970, 1032, 80, c.cyan, 4.6, 14)
  beat(84, 1074, 510, 80, c.green, 5.4, 14)
  beat(606, 1074, 510, 80, c.violet, 5.4, 14)

  // Plugins plug into the runtime from below.
  const py = 940 + RT
  for (const [i, x] of [206, 470, 734, 998].entries()) {
    push(
      `<path d="M ${x} ${py} V ${py - 30}" stroke="rgba(124,140,255,0.4)" stroke-width="2" stroke-dasharray="3 5"/>`,
    )
    particle(`M ${x} ${py + 20} V ${py - 30}`, 1.4, 6 + i * 0.3, c.blue, 3.4)
  }
  {
    panel(60, py, 1080, 164 + AP)
    text(84, py + 32, t.plugins, { size: 14, weight: 800, fill: c.blue, ls: 1.6 })
    text(84, py + 54, t.pluginsDetail, { size: 13, fill: c.muted })
    const moduleIcons = ['briefcase', 'book', 'flow', 'layout']
    t.modules.forEach(([label, sub], i) => {
      const x = 84 + i * 264
      for (const px of [x + 70, x + 120, x + 170]) {
        push(
          `<rect x="${px - 5}" y="${py + 68}" width="10" height="8" rx="2" fill="${c.blue}" class="pin"` +
            ` style="animation-delay:${i * 0.15}s"/>`,
        )
      }
      chip(x, py + 76, 240, 66, moduleIcons[i], label, { sub })
    })

    // An application built from plugins: a router hands each task to its own worker session.
    const ay = py + 156
    const cyan = { color: c.cyan, fill: 'rgba(56,214,255,0.08)', stroke: 'rgba(56,214,255,0.4)' }
    panel(84, ay, 1032, 62, { r: 14, fill: 'rgba(56,214,255,0.05)', stroke: 'rgba(56,214,255,0.42)' })
    icon('apps', 116, ay + 31, 26, c.cyan)
    text(144, ay + 26, t.app[0], { size: 13.5, weight: 800, fill: c.cyan, ls: 1.2 })
    text(144, ay + 47, t.app[1], { size: 13, fill: c.muted })
    const chainIcons = ['chat', 'split', 'terminal']
    t.appChain.forEach((label, i) => {
      const x = 544 + i * 194
      chip(x, ay + 10, 172, 42, chainIcons[i], label, { ...cyan, size: 13.5 })
      if (i)
        push(
          `<path d="M ${x - 19} ${ay + 31} H ${x - 3}" stroke="${c.cyan}" stroke-width="2" stroke-dasharray="4 4"` +
            ' class="march"/>',
        )
    })
  }
  beat(84, py + 76, 1032, 66, c.blue, 6.2, 12)
  beat(84, py + 156, 1032, 62, c.cyan, 7, 14)

  // Two value directions on the same foundation.
  const vy = 1150 + RT + AP
  push(
    `<path d="M 324 ${vy - 46} V ${vy}" stroke="rgba(52,211,153,0.5)" stroke-width="2" stroke-dasharray="3 5"/>`,
  )
  particle(`M 324 ${vy - 46} V ${vy}`, 1.4, 7.6, c.green, 3.6)
  push(
    `<path d="M 876 ${vy - 46} V ${vy}" stroke="${c.amber}" stroke-width="2" stroke-dasharray="5 5" class="march"/>`,
  )
  particle(`M 876 ${vy - 46} V ${vy}`, 1.4, 8.2, c.amber, 3.6)
  {
    panel(60, vy, 528, 196, { fill: 'rgba(52,211,153,0.06)', stroke: 'rgba(52,211,153,0.55)' })
    text(84, vy + 32, t.fde[0], { size: 14, weight: 800, fill: c.green, ls: 1.4 })
    text(84, vy + 54, t.fde[1], { size: 13, fill: c.muted })
    const fdeIcons = ['book', 'database', 'building', 'code']
    t.fdeItems.forEach((label, i) => {
      const x = 84 + (i % 2) * 244
      const y = vy + 72 + Math.floor(i / 2) * 54
      chip(x, y, 232, 44, fdeIcons[i], label, {
        color: c.green,
        fill: 'rgba(52,211,153,0.08)',
        stroke: 'rgba(52,211,153,0.4)',
      })
    })
    text(84, vy + 186, t.fdeNote, { size: 12, fill: c.faint })

    panel(612, vy, 528, 196, { fill: 'rgba(251,191,36,0.05)', stroke: 'rgba(251,191,36,0.6)' })
    text(636, vy + 32, t.mhs[0], { size: 14, weight: 800, fill: c.amber, ls: 1.4 })
    text(636, vy + 54, t.mhs[1], { size: 13, fill: c.muted })
    const amber = {
      color: c.amber,
      fill: 'rgba(251,191,36,0.07)',
      stroke: 'rgba(251,191,36,0.45)',
    }
    chip(636, vy + 72, 220, 44, 'chip', t.mhsChain[0], amber)
    chip(896, vy + 72, 220, 44, 'gauge', t.mhsChain[1], amber)
    push(
      `<path d="M 856 ${vy + 94} H 892" stroke="${c.amber}" stroke-width="2" stroke-dasharray="4 4" class="march"/>`,
    )
    const deviceIcons = ['microscope', 'arm', 'flask']
    t.devices.forEach((label, i) => {
      chip(636 + i * 164, vy + 126, 152, 44, deviceIcons[i], label, { ...amber, size: 13.5 })
    })
    text(636, vy + 186, t.mhsNote, { size: 12, fill: c.faint })
  }
  beat(60, vy, 528, 196, c.green, 8, 18)
  beat(612, vy, 528, 196, c.amber, 8.6, 18)

  text(W / 2, H - 20, t.footer, { size: 13.5, fill: c.muted, anchor: 'middle' })
  push('</g>', '</svg>')
  return `${out.join('\n')}\n`
}

for (const [language, translation] of Object.entries(translations)) {
  const file = resolve(root, `docs/assets/architecture${language === 'en' ? '' : '.zh-CN'}.svg`)
  const svg = render(translation, language)
  if (check) {
    if (readFileSync(file, 'utf8') !== svg) throw new Error(`Architecture illustration is stale: ${file}`)
  } else {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, svg)
  }
}
console.log(
  check
    ? 'Architecture illustrations are current (2 languages).'
    : 'Rendered architecture illustrations (2 languages).',
)
