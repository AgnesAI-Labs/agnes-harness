import { createHash } from 'node:crypto'
import type { ChannelAttachmentVerbosity } from '@agnes/extension-api'
import type {
  AcpPermissionKind,
  ChannelCapabilities,
  ChannelManifest,
  UINode,
  UITimeline,
  UiSurfaceRecord,
} from '@agnes/protocol'
import { surfaceText } from '@agnes/protocol/intelligent-ui'
import type { Block, CardBlock, ChannelMessage, FileBlock } from '../adapter.js'
import { attachPendingArtifact, pendingArtifactOf } from '../artifact-delivery.js'
import { decisionKey } from '../decision.js'
import { escapeReviewText } from '../degrade.js'
import { surfaceBlock } from './surface.js'
import { chunkText } from './throttle.js'

// UINode's approval options are Agnes' own vocabulary (it has a 'allow_permanent' entry for the
// durable-grant flow, core/src/project/ui.ts:1018-1023); the channel card only understands ACP's
// four native PermissionOptionKind values and has no "grant permanently" button to offer, so that
// entry is dropped rather than forwarded to a wire field that cannot represent it.
const ACP_OPTION_KINDS = new Set<AcpPermissionKind>([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always',
])
function toAcpOptions(options: readonly string[]): AcpPermissionKind[] {
  return options.filter((o): o is AcpPermissionKind => ACP_OPTION_KINDS.has(o as AcpPermissionKind))
}

const STATUS_LABEL: Record<string, string> = {
  planned: '排队',
  awaiting_approval: '等待审批',
  running: '运行中',
  completed: '完成',
  failed: '失败',
  cancelled: '已取消',
}

type SlotPayload = {
  title?: string
  body?: string
  link?: string
  text?: string
  chart?: unknown
  actions?: CardBlock['actions']
}

function asSlotPayload(value: unknown): SlotPayload {
  return typeof value === 'object' && value !== null ? (value as SlotPayload) : {}
}

function slotBlocks(slot: string, value: unknown, requestSeq?: number): Block[] {
  const payload = asSlotPayload(value)
  if (slot === 'tool.card.inline') {
    const blocks: Block[] = []
    if (payload.chart !== undefined || (payload.actions?.length ?? 0) > 0) {
      blocks.push({
        kind: 'card',
        title: payload.title ?? '',
        body: payload.chart === undefined ? '' : '（图表见桌面端）',
        ...(payload.actions === undefined ? {} : { actions: payload.actions }),
        ...(requestSeq === undefined ? {} : { requestSeq }),
      })
    }
    return blocks
  }
  if (slot === 'notification') {
    return [
      {
        kind: 'card',
        title: payload.title ?? '',
        body: payload.body ?? '',
        ...(payload.link === undefined ? {} : { fields: [['链接', payload.link]] }),
      },
    ]
  }
  if (slot === 'status.line') {
    return [{ kind: 'text', markdown: payload.text ?? '' }]
  }
  return []
}

export function whatToDraw(
  node: UINode,
  context: {
    costLine: boolean
    artifactsUrl?: string
    approvalTextChars?: number
    caps: ChannelCapabilities
    verbosity?: ChannelAttachmentVerbosity
  },
): ChannelMessage | null {
  switch (node.kind) {
    case 'user': {
      // All channel submissions are suppressed, including those from another bound adapter.
      // Do not guess origin from message text: identical text typed in AGH is still a new input.
      // Old projections have no correlation: never backfill their previously private user input.
      if (!node.commandId || node.origin === 'system' || /^channel:[a-f0-9]{64}$/.test(node.commandId))
        return null
      const lines: string[] = []
      const files: FileBlock[] = []
      const base = context.artifactsUrl?.replace(/\/+$/, '')
      for (const block of node.content) {
        if (block.type === 'text') {
          if (!block.reference) lines.push(block.text)
          continue
        }
        if (block.type === 'resource_link' && block.attachment?.artifact) {
          const artifact = block.attachment.artifact
          const name = block.name ?? 'attachment'
          const mime = block.mimeType ?? artifact.mime
          const fileBlock: FileBlock = {
            kind: 'file',
            name,
            mime,
            ...(base === undefined ? {} : { url: `${base}/${artifact.sha256}` }),
          }
          attachPendingArtifact(fileBlock, {
            sha256: artifact.sha256,
            size: artifact.size,
            mime,
            name,
          })
          files.push(fileBlock)
          continue
        }
        lines.push('[附件请在 AGH 中查看]')
      }
      const body = lines.join('\n')
      const blocks: Block[] = []
      if (body.trim()) blocks.push({ kind: 'text', markdown: `来自 AGH 的用户消息：\n\n${body}` })
      else if (files.length > 0) blocks.push({ kind: 'text', markdown: '来自 AGH 的用户消息：' })
      blocks.push(...files)
      return blocks.length > 0 ? { blocks } : null
    }
    case 'compaction':
      return null
    case 'assistant':
      // A node still streaming is not an answer yet; an empty one that stopped is an attempt whose
      // text was lost with its process, and a retry follows it.
      return node.streaming || node.text === '' ? null : { blocks: [{ kind: 'text', markdown: node.text }] }
    case 'tool': {
      const blocks: Block[] =
        context.verbosity === 'concise'
          ? []
          : [{ kind: 'text', markdown: `⚙ ${node.name} · ${STATUS_LABEL[node.status] ?? node.status}` }]
      for (const fill of node.slots ?? []) {
        if (fill.slot === 'tool.card.inline') {
          blocks.push(...slotBlocks(fill.slot, fill.payload, fill.requestSeq))
        }
      }
      return blocks.length === 0 ? null : { blocks }
    }
    case 'approval':
      if (node.state === 'decided') {
        const limit = context.approvalTextChars ?? Infinity
        const verdict = node.decision?.verdict === 'rejected' ? '拒绝' : '批准'
        const label = `已${verdict}`
        const by = node.decision?.byLabel === undefined ? '' : ` by ${node.decision.byLabel}`
        const full = `${label}${by}`
        const markdown = full.length <= limit ? full : label
        return {
          blocks: [{ kind: 'text', markdown: markdown.length <= limit ? markdown : verdict.slice(0, limit) }],
        }
      }
      if (node.state === 'expired') {
        const limit = context.approvalTextChars ?? Infinity
        const stopped = node.decision?.reason === 'stopped'
        const full = stopped ? '任务已停止，审批已撤销' : '审批已超时'
        const markdown = full.length <= limit ? full : (stopped ? '撤销' : '超时').slice(0, limit)
        return { blocks: [{ kind: 'text', markdown }] }
      }
      return {
        blocks: [
          ...(node.subjectText
            ? [{ kind: 'text' as const, markdown: escapeReviewText(node.subjectText) }]
            : []),
          {
            kind: 'approval',
            title: '需要审批',
            summary: node.summary,
            risk: node.risk,
            options: toAcpOptions(node.options),
            ...(node.decisionRef ? { decisionKey: decisionKey(node.decisionRef) } : {}),
            ...(node.requestSeq === undefined ? {} : { requestSeq: node.requestSeq }),
            ...(node.expiresAt === undefined ? {} : { expiresAt: node.expiresAt }),
          },
        ],
      }
    case 'cost':
      return context.costLine
        ? { blocks: [{ kind: 'text', markdown: `本轮费用 ${node.credits ?? 0} credits` }] }
        : null
    case 'artifact': {
      const base = context.artifactsUrl?.replace(/\/+$/, '')
      const fileBlock: FileBlock = {
        kind: 'file',
        name: node.name,
        mime: node.ref.mime,
        ...(base === undefined ? {} : { url: `${base}/${node.ref.sha256}` }),
      }
      attachPendingArtifact(fileBlock, {
        sha256: node.ref.sha256,
        size: node.ref.size,
        mime: node.ref.mime,
        name: node.name,
      })
      return {
        blocks: [fileBlock],
      }
    }
    case 'slot': {
      const blocks = slotBlocks(node.fill.slot, node.fill.payload, node.fill.requestSeq)
      return blocks.length === 0 ? null : { blocks }
    }
    case 'tool-source-pending':
      return {
        blocks: [{ kind: 'text', markdown: `${node.sources.join('、')} 还在连接，本轮先不使用它` }],
      }
    case 'memory-external-change':
      return {
        blocks: [
          {
            kind: 'text',
            markdown: `记忆 ${node.paths.join('、')} 在记忆提供方之外被修改，已按现状载入`,
          },
        ],
      }
    case 'workspace-undo':
      return {
        blocks: [
          {
            kind: 'text',
            markdown:
              node.conflicts > 0
                ? `第 ${node.turn} 轮的撤销被拒绝：${node.conflicts} 个文件在该轮之后又被改动`
                : node.failed > 0
                  ? `第 ${node.turn} 轮的撤销中途停止：已恢复 ${node.restored} 个，未恢复 ${node.failed} 个`
                  : `已撤销第 ${node.turn} 轮对文件的改动：恢复了 ${node.restored} 个文件`,
          },
        ],
      }
    case 'ledger-recovery':
      return {
        blocks: [
          {
            kind: 'text',
            markdown: `已恢复至有效日志事件 ${node.validThroughSeq}；损坏尾部已隔离。诊断编号：${node.diagnosticId}`,
          },
        ],
      }
    case 'context-sections':
    case 'contribute-conflict':
    case 'refinement-run':
    case 'refinement-save':
    case 'context':
      // Advisory diagnostic rows for /context, a background experience review's progress, and
      // harness-internal notices (hook notes, per-request fact snapshots) riding the user/message
      // channel -- none is a message meant for a chat surface's human audience, so this gets the
      // same treatment as system inputs and compaction above: no channel message for this node.
      return null
  }
}

/** Unsupported forms retain the authenticated Web fallback. */
export function drawSurfaceMessage(
  record: UiSurfaceRecord,
  sessionId: string,
  webUrl?: string,
  native = false,
): ChannelMessage {
  const path = `/?session=${encodeURIComponent(sessionId)}&surface=${encodeURIComponent(record.surface.id)}`
  const link = webUrl ? new URL(path, webUrl).href : path
  const block = native ? surfaceBlock(record, sessionId, link) : undefined
  if (block) return { blocks: [block] }
  const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}[\]()<>#!|]/g, '\\$&')
  return {
    blocks: [
      {
        kind: 'text',
        markdown:
          escapeMarkdown(surfaceText(record.surface)) +
          `\n${record.status === 'closed' ? 'Closed / 已关闭' : 'Submit in authenticated Web / 在认证 Web 中提交'}: [Open / 打开](${link})\nAnswers do not grant tool permission / 回答不授予工具权限。`,
      },
    ],
  }
}

export function splitChannelMessage(
  message: ChannelMessage,
  limits: ChannelManifest['limits'],
): ChannelMessage[] {
  const messages: ChannelMessage[] = []
  let blocks: ChannelMessage['blocks'] = []
  const flush = (): void => {
    if (blocks.length === 0) return
    messages.push({ ...message, blocks })
    blocks = []
  }
  const review = message.blocks.some((block) => block.kind === 'approval')
  const limit = review
    ? Math.max(1, Math.min(limits.textChars, Math.floor((limits.cardBytes - 1024) / 12)))
    : limits.textChars
  let textChars = 0
  for (const block of message.blocks) {
    if (block.kind !== 'text') {
      if (block.kind === 'approval' || block.kind === 'surface') {
        flush()
        textChars = 0
      }
      blocks.push(block)
      if (block.kind === 'approval' || block.kind === 'surface') flush()
      continue
    }
    if (block.markdown.length === 0) {
      blocks.push(block)
      continue
    }
    let remaining = block.markdown
    while (remaining.length > 0) {
      if (textChars === limit) {
        flush()
        textChars = 0
      }
      const capacity = limit - textChars
      const markdown = chunkText(remaining, capacity)[0]
      if (markdown === undefined || markdown.length === 0) throw new Error('text chunker made no progress')
      blocks.push({ kind: 'text', markdown })
      textChars += markdown.length
      remaining = remaining.slice(markdown.length)
    }
  }
  flush()
  return messages
}

export function contentHash(message: ChannelMessage): string {
  const normalized = {
    ...message,
    blocks: message.blocks.map((block) => {
      if (block.kind !== 'file') return block
      const pending = pendingArtifactOf(block)
      const base = block.bytes !== undefined ? { ...block, bytes: block.bytes.length } : block
      return pending ? { ...base, artifactSha256: pending.sha256, artifactSize: pending.size } : base
    }),
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}
type Watermark = Pick<UITimeline, 'generation' | 'upto'>

export function stale(timeline: Watermark, previous: Watermark | undefined): boolean {
  if (previous === undefined) return false
  if (timeline.generation < previous.generation) return true
  return timeline.generation === previous.generation && timeline.upto < previous.upto
}

export function completedReplies(timeline: UITimeline): ReadonlySet<string> {
  const replies = new Set<string>()
  for (const turn of timeline.turns) {
    if (turn.status === 'completed' && turn.finalAssistantId) replies.add(turn.finalAssistantId)
  }
  return replies
}
