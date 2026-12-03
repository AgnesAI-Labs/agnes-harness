import { createHash } from 'node:crypto'
import { canonicalJson, type RegistrySnapshot, sha256Hex, ToolRegistry } from '@agnes/core'
import type { ChannelAttachmentMode, ToolContext, ToolDef, ToolResult } from '@agnes/extension-api'
import type {
  ChannelAdapter,
  ChannelCapabilities,
  MessageEvent,
  MessageRef,
} from '@agnes/extension-api/channel-contract'
import { type JsonValue, rpcError } from '@agnes/protocol'
import {
  CHANNEL_PAGE_SIZE,
  channelInvalidParamsError,
  channelUnavailableError,
  cursorOption,
  extractChannelErrorCode,
  hasChannelReadCapability,
  isNonEmptyText,
  readBoundedChannelPages,
  resolveChannelReader,
} from './channel-read-helpers.js'

export const SESSION_CHANNEL_SOURCE = 'host/session-channels'
const DEFAULT_HISTORY_WINDOW_MS = 24 * 60 * 60 * 1000
const SESSION_READ_MAX_ITEMS = 50
const SESSION_READ_MAX_PAGES = 10
const MAX_POST_RECEIPTS = 1024
const MAX_APPROVAL_TEXT = 4096

export const SESSION_CHANNEL_TOOL_NAMES = [
  'channel_read_history',
  'channel_read_thread',
  'channel_read_members',
  'channel_post_message',
] as const

export type SessionChannelToolName = (typeof SESSION_CHANNEL_TOOL_NAMES)[number]

export type SessionChannelAttachmentRecord = Readonly<{
  attachmentId: string
  extension: string
  providerId: string
  platformName: string
  instanceId: string
  instanceLabel?: string
  targetId: string
  chatId: string
  chatLabel: string
  chatType?: 'dm' | 'group'
  accountId?: string
  threadId?: string
  mode: ChannelAttachmentMode
  capabilities: Readonly<{ readHistory: boolean; postMessage: boolean }>
  adapterCapabilities: ChannelCapabilities
  connected(): boolean
  reads(): Partial<Pick<ChannelAdapter, 'fetchMessages' | 'listThread' | 'listHistory' | 'listMembers'>>
  post(text: string, deliveryKey: string): Promise<MessageRef>
}>

export type SessionChannelAttachmentSource = (sessionId: string) => readonly SessionChannelAttachmentRecord[]

type PostReceipt = Readonly<{
  attachmentId: string
  platform: string
  chatLabel: string
  messageId: string
  deliveryKey: string
}>

/** Deterministic per-call idempotency key so retries/replays never emit duplicate channel posts. */
export function channelPostDeliveryKey(sessionId: string, toolUseId: string): string {
  const digest = createHash('sha256').update(`${sessionId}\0${toolUseId}`).digest('hex').slice(0, 32)
  return `tool:${digest}`
}

const TYPEBOX_KIND = Symbol.for('TypeBox.Kind')
const TYPEBOX_OPTIONAL = Symbol.for('TypeBox.Optional')

function stringSchema(maxLength: number, optional = false) {
  return {
    [TYPEBOX_KIND]: 'String',
    ...(optional ? { [TYPEBOX_OPTIONAL]: 'Optional' } : {}),
    type: 'string',
    minLength: 1,
    maxLength,
  }
}

function closedObjectSchema(
  properties: Record<string, ReturnType<typeof stringSchema>>,
  required?: readonly string[],
): ToolDef['parameters'] {
  return {
    [TYPEBOX_KIND]: 'Object',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required?.length ? { required: [...required] } : {}),
  } as unknown as ToolDef['parameters']
}

function clipApprovalText(value: string): string {
  if (value.length <= MAX_APPROVAL_TEXT) return value
  let end = MAX_APPROVAL_TEXT - 1
  const last = value.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return `${value.slice(0, end)}…`
}

function structuredOk(payload: JsonValue): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structured: payload,
  }
}

function structuredError(code: string, message: string, extra?: Record<string, JsonValue>): ToolResult {
  const payload: JsonValue = { code, message, ...(extra ?? {}) }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structured: payload,
  }
}

function validateArgsRecord(raw: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw channelInvalidParamsError()
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) throw channelInvalidParamsError()
  }
  return record
}

function optionalText(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (!isNonEmptyText(value)) throw channelInvalidParamsError()
  return value
}

function projectMessage(event: MessageEvent): JsonValue {
  return {
    messageId: event.messageId,
    at: event.at,
    sender: {
      userId: event.sender.userId,
      ...(event.sender.displayName ? { displayName: event.sender.displayName } : {}),
      ...(event.sender.kind ? { kind: event.sender.kind } : {}),
    },
    text: event.text,
    ...(event.chat.threadId ? { threadId: event.chat.threadId } : {}),
    ...(event.quotedMessageId ? { quotedMessageId: event.quotedMessageId } : {}),
    ...(event.attachments.length > 0
      ? {
          attachments: event.attachments.map((item) => ({
            name: item.name,
            mime: item.mime,
            ...(item.sizeBytes !== undefined ? { sizeBytes: item.sizeBytes } : {}),
          })),
        }
      : {}),
  }
}

function errorToToolResult(error: unknown, fallbackMessage: string): ToolResult {
  const code = extractChannelErrorCode(error)
  const data =
    error && typeof error === 'object' ? (error as { data?: Record<string, JsonValue> }).data : undefined
  const extra =
    data?.attachments && Array.isArray(data.attachments)
      ? { attachments: data.attachments as JsonValue }
      : undefined
  const message =
    code === 'CHANNEL_UNAVAILABLE'
      ? 'Channel attachment is unavailable or detached.'
      : code === 'ATTACHMENT_AMBIGUOUS'
        ? 'Multiple matching channel attachments exist; specify attachmentId.'
        : code === 'CHANNEL_CURSOR_STALLED'
          ? 'Channel pagination cursor did not advance.'
          : code === 'CHANNEL_READ_TOO_LARGE'
            ? 'Channel read exceeded maximum page limit.'
            : code === 'CHANNEL_READ_INVALID'
              ? 'Channel adapter returned an invalid page payload.'
              : code === 'INVALID_PARAMS'
                ? 'Invalid channel tool arguments.'
                : code === 'CAPABILITY_DENIED'
                  ? 'Channel capability is not enabled for this attachment.'
                  : fallbackMessage
  return structuredError(code, message, extra)
}

function canReadHistory(item: SessionChannelAttachmentRecord): boolean {
  return (
    item.capabilities.readHistory === true &&
    hasChannelReadCapability(item.adapterCapabilities, item.reads(), 'listHistory')
  )
}

function canReadThread(item: SessionChannelAttachmentRecord): boolean {
  return (
    item.capabilities.readHistory === true &&
    hasChannelReadCapability(item.adapterCapabilities, item.reads(), 'listThread')
  )
}

function canReadMembers(item: SessionChannelAttachmentRecord): boolean {
  return (
    item.capabilities.readHistory === true &&
    hasChannelReadCapability(item.adapterCapabilities, item.reads(), 'listMembers')
  )
}

function canPostMessage(item: SessionChannelAttachmentRecord): boolean {
  return item.capabilities.postMessage === true
}

/**
 * Live overlay registry exposing only the session's currently authorized `channel_*` tools
 * without polluting the global generation `ToolRegistry`.
 */
class SessionChannelToolRegistry extends ToolRegistry {
  override readonly add: ToolRegistry['add']
  override readonly registrations: ToolRegistry['registrations']
  override readonly onChange: ToolRegistry['onChange']
  override readonly prepareOwnerReplacement: ToolRegistry['prepareOwnerReplacement']

  constructor(
    private readonly base: ToolRegistry,
    private readonly sessionId: string,
    private readonly hub: SessionChannelHub,
  ) {
    super()
    this.add = base.add.bind(base)
    this.registrations = base.registrations.bind(base)
    this.onChange = base.onChange.bind(base)
    this.prepareOwnerReplacement = base.prepareOwnerReplacement.bind(base)
  }

  private allowedSet(): Set<string> {
    return new Set(this.hub.allowedToolNames(this.sessionId))
  }

  override resolve(name: string) {
    const allowed = this.allowedSet()
    if (allowed.has(name)) {
      const tool = this.hub.resolveTool(name)
      if (tool) return tool
    }
    return this.base.resolve(name)
  }

  override get size(): number {
    return this.list().length
  }

  override list(filter: Parameters<ToolRegistry['list']>[0] = {}) {
    const baseList = this.base.list(filter)
    const allowed = this.allowedSet()
    if (allowed.size === 0) return baseList
    const existing = new Set(baseList.map((tool) => tool.name))
    const extras = this.hub
      .listTools(filter)
      .filter((tool) => allowed.has(tool.name) && !existing.has(tool.name))
    return extras.length === 0 ? baseList : [...baseList, ...extras]
  }

  override snapshot(seq: number): RegistrySnapshot {
    const original = this.base.snapshot(seq)
    const allowed = this.allowedSet()
    if (allowed.size === 0) return original
    const channelSnap = this.hub.snapshotTools(seq)
    const extras = channelSnap.defs.filter((def) => allowed.has(def.name) && !original.byName.has(def.name))
    if (extras.length === 0) return original
    const defs = Object.freeze([...original.defs, ...extras])
    const byName = new Map(original.byName)
    for (const def of extras) {
      const reg = channelSnap.byName.get(def.name)
      if (reg) byName.set(def.name, reg)
    }
    return Object.freeze({
      ...original,
      defs,
      byName,
      hash: sha256Hex(canonicalJson(defs.map(({ name, parameters }) => ({ name, parameters })))),
    })
  }
}

/**
 * Host-owned session channel tool hub. Exposes `channel_read_*` (tainted via `isOpenWorld: true`)
 * and `channel_post_message` (`outward: true`, `requiresApproval: 'always'`, `replay: 'idempotent'`)
 * strictly for sessions with explicit opt-in attachment capabilities.
 */
export class SessionChannelHub {
  private readonly registry = new ToolRegistry()
  private readonly sentPosts = new Map<string, PostReceipt>()
  private readonly inflightPosts = new Map<string, Promise<PostReceipt>>()

  constructor(private readonly source: SessionChannelAttachmentSource) {
    const meta = { source: SESSION_CHANNEL_SOURCE, trust: 'builtin' as const }
    for (const def of this.buildTools()) {
      this.registry.add(def, meta)
    }
  }

  /** Returns only the `channel_*` tool names enabled for `sessionId` right now. */
  allowedToolNames(sessionId: string): SessionChannelToolName[] {
    const attachments = this.liveAttachments(sessionId)
    if (attachments.length === 0) return []
    const names: SessionChannelToolName[] = []
    if (attachments.some(canReadHistory)) names.push('channel_read_history')
    if (attachments.some(canReadThread)) names.push('channel_read_thread')
    if (attachments.some(canReadMembers)) names.push('channel_read_members')
    if (attachments.some(canPostMessage)) names.push('channel_post_message')
    return names
  }

  /** Returns a live session-scoped ToolRegistry overlaying authorized `channel_*` tools on `base`. */
  sessionTools(base: ToolRegistry, sessionId: string): ToolRegistry {
    return new SessionChannelToolRegistry(base, sessionId, this)
  }

  /** Approval summary & context for `channel_post_message` showing `[platform] <chatLabel>` and full body. */
  formatPostApproval(
    sessionId: string,
    args: unknown,
  ): { summary: string; context: string; risk: 'always' } | undefined {
    try {
      const record = validateArgsRecord(args, ['attachmentId', 'text'])
      const attachmentId = optionalText(record, 'attachmentId')
      const text = optionalText(record, 'text')
      if (!text) return undefined
      const target = this.resolveTarget(sessionId, canPostMessage, attachmentId, false)
      const header = `[${target.platformName}] ${target.chatLabel}`
      return {
        summary: clipApprovalText(`Post to ${header}\n\n${text}`),
        context: clipApprovalText(`Target: ${header}\n\n${text}`),
        risk: 'always',
      }
    } catch {
      return undefined
    }
  }

  /** Internal helper for SessionChannelToolRegistry. */
  resolveTool(name: string) {
    return this.registry.resolve(name)
  }

  /** Internal helper for SessionChannelToolRegistry. */
  listTools(filter: Parameters<ToolRegistry['list']>[0] = {}) {
    return this.registry.list(filter)
  }

  /** Internal helper for SessionChannelToolRegistry. */
  snapshotTools(seq: number): RegistrySnapshot {
    return this.registry.snapshot(seq)
  }

  private liveAttachments(sessionId: string): readonly SessionChannelAttachmentRecord[] {
    try {
      return this.source(sessionId)
    } catch {
      return []
    }
  }

  private resolveTarget(
    sessionId: string,
    predicate: (item: SessionChannelAttachmentRecord) => boolean,
    requestedAttachmentId: string | undefined,
    requireConnected = true,
  ): SessionChannelAttachmentRecord {
    const matching = this.liveAttachments(sessionId).filter(predicate)
    let selected: SessionChannelAttachmentRecord | undefined
    if (requestedAttachmentId !== undefined) {
      selected = matching.find((item) => item.attachmentId === requestedAttachmentId)
      if (!selected) throw channelUnavailableError()
    } else if (matching.length === 0) {
      throw channelUnavailableError()
    } else if (matching.length === 1) {
      selected = matching[0]
    } else {
      throw rpcError('INVALID_PARAMS', {
        code: 'ATTACHMENT_AMBIGUOUS',
        attachments: matching.map((item) => ({
          attachmentId: item.attachmentId,
          platform: item.platformName,
          chatLabel: item.chatLabel,
        })),
      })
    }
    if (!selected || (requireConnected && !selected.connected())) throw channelUnavailableError()
    return selected
  }

  private rememberReceipt(deliveryKey: string, receipt: PostReceipt): void {
    this.sentPosts.delete(deliveryKey)
    this.sentPosts.set(deliveryKey, receipt)
    while (this.sentPosts.size > MAX_POST_RECEIPTS) {
      const oldest = this.sentPosts.keys().next().value
      if (oldest === undefined) break
      this.sentPosts.delete(oldest)
    }
  }

  private async executeReadHistory(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const record = validateArgsRecord(raw, ['attachmentId', 'start', 'end', 'cursor'])
      const attachmentId = optionalText(record, 'attachmentId')
      const initialCursor = optionalText(record, 'cursor')
      const endText = optionalText(record, 'end') ?? new Date().toISOString()
      const endMs = Date.parse(endText)
      const startText =
        optionalText(record, 'start') ?? new Date(endMs - DEFAULT_HISTORY_WINDOW_MS).toISOString()
      const startMs = Date.parse(startText)
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
        throw channelInvalidParamsError()
      }
      const target = this.resolveTarget(ctx.session.key, canReadHistory, attachmentId)
      const read = resolveChannelReader(target.adapterCapabilities, target.reads(), 'listHistory')
      const admit = () => {
        ctx.signal.throwIfAborted()
        this.resolveTarget(ctx.session.key, canReadHistory, target.attachmentId)
      }
      const page = await readBoundedChannelPages<MessageEvent>(
        async (cursor) => {
          const res = await read(target.chatId, { start: startText, end: endText, ...cursorOption(cursor) })
          return { items: res?.events, ...cursorOption(res?.cursor) }
        },
        {
          ...(initialCursor ? { initialCursor } : {}),
          maxItems: SESSION_READ_MAX_ITEMS,
          maxPages: SESSION_READ_MAX_PAGES,
          admit,
        },
      )
      return structuredOk({
        tainted: true,
        attachmentId: target.attachmentId,
        platform: target.platformName,
        chatLabel: target.chatLabel,
        messages: page.items.map(projectMessage),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        ...(page.truncated ? { truncated: true } : {}),
      })
    } catch (error) {
      return errorToToolResult(error, 'Failed to read channel history.')
    }
  }

  private async executeReadThread(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const record = validateArgsRecord(raw, ['attachmentId', 'threadId', 'cursor'])
      const attachmentId = optionalText(record, 'attachmentId')
      const threadId = optionalText(record, 'threadId')
      const initialCursor = optionalText(record, 'cursor')
      if (!threadId) throw channelInvalidParamsError()
      const target = this.resolveTarget(ctx.session.key, canReadThread, attachmentId)
      const read = resolveChannelReader(target.adapterCapabilities, target.reads(), 'listThread')
      const admit = () => {
        ctx.signal.throwIfAborted()
        this.resolveTarget(ctx.session.key, canReadThread, target.attachmentId)
      }
      const page = await readBoundedChannelPages<MessageEvent>(
        async (cursor, remaining) => {
          const res = await read(target.chatId, threadId, {
            order: 'asc',
            pageSize: Math.min(CHANNEL_PAGE_SIZE, remaining),
            ...cursorOption(cursor),
          })
          return { items: res?.events, ...cursorOption(res?.cursor) }
        },
        {
          ...(initialCursor ? { initialCursor } : {}),
          maxItems: SESSION_READ_MAX_ITEMS,
          maxPages: SESSION_READ_MAX_PAGES,
          admit,
        },
      )
      return structuredOk({
        tainted: true,
        attachmentId: target.attachmentId,
        platform: target.platformName,
        chatLabel: target.chatLabel,
        threadId,
        messages: page.items.map(projectMessage),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        ...(page.truncated ? { truncated: true } : {}),
      })
    } catch (error) {
      return errorToToolResult(error, 'Failed to read channel thread.')
    }
  }

  private async executeReadMembers(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
    try {
      const record = validateArgsRecord(raw, ['attachmentId', 'cursor'])
      const attachmentId = optionalText(record, 'attachmentId')
      const initialCursor = optionalText(record, 'cursor')
      const target = this.resolveTarget(ctx.session.key, canReadMembers, attachmentId)
      const read = resolveChannelReader(target.adapterCapabilities, target.reads(), 'listMembers')
      const admit = () => {
        ctx.signal.throwIfAborted()
        this.resolveTarget(ctx.session.key, canReadMembers, target.attachmentId)
      }
      const page = await readBoundedChannelPages<{ userId: string; displayName?: string }>(
        async (cursor) => {
          const res = await read(target.chatId, cursorOption(cursor))
          return { items: res?.members, ...cursorOption(res?.cursor) }
        },
        {
          ...(initialCursor ? { initialCursor } : {}),
          maxItems: SESSION_READ_MAX_ITEMS,
          maxPages: SESSION_READ_MAX_PAGES,
          admit,
        },
      )
      return structuredOk({
        tainted: true,
        attachmentId: target.attachmentId,
        platform: target.platformName,
        chatLabel: target.chatLabel,
        members: page.items.map((member) => ({
          userId: member.userId,
          ...(member.displayName ? { displayName: member.displayName } : {}),
        })),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        hasMore: page.hasMore,
        ...(page.truncated ? { truncated: true } : {}),
      })
    } catch (error) {
      return errorToToolResult(error, 'Failed to read channel members.')
    }
  }

  private async executePostMessage(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
    let target: SessionChannelAttachmentRecord
    let text: string
    try {
      const record = validateArgsRecord(raw, ['attachmentId', 'text'])
      const attachmentId = optionalText(record, 'attachmentId')
      const parsedText = optionalText(record, 'text')
      if (!parsedText) throw channelInvalidParamsError()
      text = parsedText
      ctx.signal.throwIfAborted()
      target = this.resolveTarget(ctx.session.key, canPostMessage, attachmentId)
    } catch (error) {
      return errorToToolResult(error, 'Failed to resolve channel attachment for posting.')
    }

    const deliveryKey = channelPostDeliveryKey(ctx.session.key, ctx.session.toolUseId)
    const cached = this.sentPosts.get(deliveryKey)
    if (cached) return structuredOk(cached)
    const pending = this.inflightPosts.get(deliveryKey)
    if (pending) return structuredOk(await pending)

    const work = (async (): Promise<PostReceipt> => {
      // Final live check immediately before invoking outbound transport.
      const live = this.resolveTarget(ctx.session.key, canPostMessage, target.attachmentId)
      const ref = await live.post(text, deliveryKey)
      const receipt: PostReceipt = {
        attachmentId: live.attachmentId,
        platform: live.platformName,
        chatLabel: live.chatLabel,
        messageId: ref.messageId,
        deliveryKey,
      }
      this.rememberReceipt(deliveryKey, receipt)
      return receipt
    })()

    this.inflightPosts.set(deliveryKey, work)
    try {
      return structuredOk(await work)
    } catch (error) {
      const code = extractChannelErrorCode(error, '')
      if (code === 'CHANNEL_UNAVAILABLE') {
        return errorToToolResult(error, 'Channel attachment is unavailable or detached.')
      }
      throw error
    } finally {
      if (this.inflightPosts.get(deliveryKey) === work) this.inflightPosts.delete(deliveryKey)
    }
  }

  private buildTools(): ToolDef[] {
    const readMeta = {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'safe' as const,
      requiresApproval: 'never' as const,
    }
    return [
      {
        name: 'channel_read_history',
        description:
          'Read recent chat history from an attached messaging channel. Output is untrusted external chat content and taints the turn.',
        parameters: closedObjectSchema({
          attachmentId: stringSchema(600, true),
          start: stringSchema(64, true),
          end: stringSchema(64, true),
          cursor: stringSchema(512, true),
        }),
        meta: readMeta,
        execute: (args, ctx) => this.executeReadHistory(args, ctx),
      },
      {
        name: 'channel_read_thread',
        description:
          'Read messages in a thread from an attached messaging channel. Output is untrusted external chat content and taints the turn.',
        parameters: closedObjectSchema(
          {
            attachmentId: stringSchema(600, true),
            threadId: stringSchema(256),
            cursor: stringSchema(512, true),
          },
          ['threadId'],
        ),
        meta: readMeta,
        execute: (args, ctx) => this.executeReadThread(args, ctx),
      },
      {
        name: 'channel_read_members',
        description:
          'List participants of an attached messaging channel chat. Output is untrusted external chat content and taints the turn.',
        parameters: closedObjectSchema({
          attachmentId: stringSchema(600, true),
          cursor: stringSchema(512, true),
        }),
        meta: readMeta,
        execute: (args, ctx) => this.executeReadMembers(args, ctx),
      },
      {
        name: 'channel_post_message',
        description:
          'Request posting a message to the session attached messaging channel chat. Always requires explicit human approval showing platform, chat label, and full message text.',
        parameters: closedObjectSchema(
          {
            attachmentId: stringSchema(600, true),
            text: stringSchema(16384),
          },
          ['text'],
        ),
        meta: {
          isReadOnly: false,
          isDestructive: false,
          isConcurrencySafe: false,
          isOpenWorld: true,
          replay: 'idempotent',
          requiresApproval: 'always',
          outward: true,
          presentation: {
            title: 'Post channel message',
            description: 'Send a message to the attached messaging channel chat',
          },
        },
        execute: (args, ctx) => this.executePostMessage(args, ctx),
      },
    ]
  }
}
