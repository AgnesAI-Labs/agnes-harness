import type {
  AcpPermissionKind,
  ApprovalAction,
  ChannelManifest,
  ContentBlock,
  DirectoryEntry,
  JsonValue,
  ChannelCapabilities as ProtocolChannelCapabilities,
  ChannelCredential as ProtocolChannelCredential,
  UINode,
  UiActionParams,
  UiRevision,
} from '@agnes/protocol'

export type { ApprovalAction, ChannelManifest, DirectoryEntry } from '@agnes/protocol'
export * from './channel-helpers.js'

/**
 * What a connected adapter supports. `read` is declared by `capabilities()` at run time only: the
 * manifest keeps the protocol shape, and a read that is not declared here is never called.
 */
export type ChannelCapabilities = ProtocolChannelCapabilities & {
  read?: { messages?: boolean; threads?: boolean; history?: boolean; chats?: boolean; members?: boolean }
}

export type ChatRef = {
  id: string
  type: 'dm' | 'group' | 'thread'
  threadId?: string
}

export type Sender = {
  userId: string
  unionId?: string
  displayName?: string
  /** Absent means a user. Session routing ignores `bot` senders. */
  kind?: 'user' | 'bot'
  raw: Record<string, string>
}

export type Attachment = {
  name: string
  mime: string
  bytes?: Uint8Array
  url?: string
  sizeBytes?: number
}

type EventBase = {
  eventId: string
  accountId: string
  chat: ChatRef
  sender: Sender
  at: string
}

export type MessageEvent = EventBase & {
  kind: 'message'
  messageId: string
  text: string
  attachments: Attachment[]
  mentions: { bot: boolean; replyToBot: boolean; quoteBot: boolean }
  /** The platform id of the message this one replies to or quotes, when the channel reports it. */
  quotedMessageId?: string
  /** A mention from the group assistant lane of a matched bot, not an ordinary channel route. */
  groupQuestion?: true
}

export type CardActionEvent = EventBase & {
  kind: 'cardAction'
  cardBizId: string
  value: string
  /** Bounded values from the verified platform form callback. */
  formValues?: Record<string, string | string[]>
}

export type GroupJoinEvent = EventBase & { kind: 'groupJoin' }

export type ReactionEvent = EventBase & {
  kind: 'reaction'
  messageId: string
  emoji: string
}

export type ChannelEvent = MessageEvent | CardActionEvent | GroupJoinEvent | ReactionEvent

// Protocol owns the credential wire shape. Channels re-exports the exact type instead of
// maintaining a second declaration that could drift from the generated schema.
export type ChannelCredential = ProtocolChannelCredential

export type InboundIntent = {
  sessionKey: string
  laneKey?: string
  credential: ChannelCredential
  eventId: string
  messageId: string
  content: ContentBlock[]
  kind: 'message' | 'command'
  command?: { name: string; args: string[] }
}

export type TextBlock = { kind: 'text'; markdown: string }

export type TableBlock = {
  kind: 'table'
  title?: string
  columns: string[]
  rows: string[][]
}

export type CardBlock = {
  kind: 'card'
  title: string
  body: string
  fields?: Array<[string, string]>
  actions?: Array<{ id: string; label: string; style?: 'primary' | 'danger' }>
  requestSeq?: number
}

export type ApprovalBlock = {
  kind: 'approval'
  title: string
  summary: string
  risk: 'destructive' | 'always' | 'budget' | 'unknown'
  options: AcpPermissionKind[]
  decisionKey?: string
  requestSeq?: number
  expiresAt?: string
}

type ChannelFormFieldBase = {
  name: string
  label: string
  required: boolean
  binding: 'input' | 'selection'
  /** Form component id for nested input. Omitted only for a direct binding. */
  inputKey?: string
}
export type ChannelFormField = ChannelFormFieldBase &
  (
    | { kind: 'text'; multiline?: boolean; maxLength?: number }
    | {
        kind: 'single'
        allowFreeText?: boolean
        options: readonly { value: string; label: string; description?: string }[]
      }
    | {
        kind: 'multi'
        allowFreeText?: boolean
        options: readonly { value: string; label: string; description?: string }[]
        minItems?: number
        maxItems?: number
      }
  )
export type ChannelSurfaceAction = Pick<
  UiActionParams,
  'sessionId' | 'surfaceId' | 'revision' | 'actionId' | 'input' | 'selection'
>
export type ChannelSurfaceBlock = {
  kind: 'surface'
  sessionId: string
  surfaceId: string
  revision: UiRevision
  title: string
  body?: string
  fallbackUrl: string
  form:
    | { state: 'open'; actionId: string; submitLabel: string; fields: readonly ChannelFormField[] }
    | { state: 'closed'; summary: string }
}

export type FileBlock = {
  kind: 'file'
  name: string
  mime: string
  bytes?: Uint8Array
  url?: string
}

export type LinkBlock = { kind: 'link'; title: string; url: string }

export type Block =
  | TextBlock
  | TableBlock
  | CardBlock
  | ApprovalBlock
  | ChannelSurfaceBlock
  | FileBlock
  | LinkBlock

export type MessageRef = {
  /** Verified send context retained for edits after transport restart. */
  accountId?: string
  chatType?: 'dm' | 'group'
  chatId: string
  messageId: string
  cardBizId?: string
}

export type ChatTarget = {
  /** Verified platform account for durable interaction correlation. */
  accountId?: string
  /** Verified chat type for sends after a transport restart. */
  chatType?: 'dm' | 'group'
  chatId: string
  threadId?: string
  /** Stable per-part delivery identity used by adapters that support remote idempotency keys. */
  deliveryKey?: string
}

export type ChannelMessage = {
  blocks: Block[]
  replyTo?: MessageRef
  ephemeral?: boolean
}

export type RenderContext = {
  sessionKey: string
  caps: ChannelCapabilities
  locale: string
}

export type ApprovalView = {
  requestSeq?: number
  decisionKey?: string
  summary: string
  risk: 'destructive' | 'always' | 'budget' | 'unknown'
  options: AcpPermissionKind[]
  expiresAt?: string
  requesterUserId?: string
}

export type SlotActionIntent = {
  requestSeq: number
  actionId: string
  credential: ChannelCredential
}

export type Attention = 'respond' | 'observe' | 'ignore'

export type ChannelAdapterLog = {
  info(message: string, meta?: Record<string, unknown>): void
  warn(message: string, meta?: Record<string, unknown>): void
  error(message: string, meta?: Record<string, unknown>): void
}

export type ChannelAuthMode = 'credentials' | 'qr' | 'device-code'
export type ChannelInteractiveAuthMode = 'qr' | 'device-code'

export type ChannelAuthAccountMeta = {
  accountId?: string
  displayName?: string
}

/** A normal private message from the verified sender that completed a new bot binding. */
export type ChannelAuthFirstMessage = {
  messageId: string
  chatId: string
  userId: string
  content: ContentBlock[]
}

/** Step yielded by a channel provider's `startAuth` flow to the Host. Plaintext credentials stay inside Host. */
export type ChannelAuthStep =
  | { state: 'qr'; qrPayload: string; expiresAt: string; hint?: string }
  | { state: 'device-code'; userCode: string; verificationUrl: string; expiresAt: string; hint?: string }
  | { state: 'scanned'; hint?: string }
  | { state: 'verify-code'; prompt?: string; minLength?: number; maxLength?: number; expiresAt?: string }
  | {
      state: 'completed'
      credentials: Record<string, string>
      accountMeta?: ChannelAuthAccountMeta
      /** Host-only input, used after admitting a new verified session. Never sent to auth clients. */
      firstMessage?: ChannelAuthFirstMessage
    }
  | { state: 'expired'; message?: string }
  | { state: 'failed'; code?: string; message?: string }

/** Sanitized RPC-safe auth step returned to clients; plaintext credentials are replaced by `secret://` refs. */
export type ChannelAuthPublicStep =
  | Exclude<ChannelAuthStep, { state: 'completed' }>
  | { state: 'completed'; credentialRefs: Record<string, string>; accountMeta?: ChannelAuthAccountMeta }

export type ChannelAuthStartInput = {
  mode: ChannelInteractiveAuthMode
  config: JsonValue
  signal: AbortSignal
  log: ChannelAdapterLog
  /** After verifying the published bot and its owner, start the private-message phase and get its deadline in epoch milliseconds. */
  beginPrivateMessageWait?: () => number
}

export interface ChannelAuthFlow {
  next(signal: AbortSignal): Promise<ChannelAuthStep>
  submitCode?(code: string, signal: AbortSignal): Promise<ChannelAuthStep>
  cancel?(): Promise<void>
}

export type ChannelCheckpointPort = {
  get(): Promise<JsonValue | undefined>
  set(value: JsonValue): Promise<void>
  clear(): Promise<void>
}

export type ChannelTransportState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'degraded'
  | 'auth-expired'
  | 'disconnected'

export type ChannelTransportStateUpdate = {
  status: ChannelTransportState
  code?: string
  accountId?: string
  displayName?: string
}

export type ConnectOptions = {
  credentials: Record<string, string>
  signal: AbortSignal
  /** Await acceptance before acknowledging the event to its source. Rejection leaves it eligible for redelivery. */
  onEvent: (event: ChannelEvent) => void | Promise<void>
  log: ChannelAdapterLog
  checkpoint?: ChannelCheckpointPort
  receiveGroupQuestions?: boolean
  onStateChange?: (update: ChannelTransportStateUpdate) => void
}

export interface ChannelAdapter {
  readonly manifest: ChannelManifest
  connect(options: ConnectOptions): Promise<void>
  disconnect(): Promise<void>
  toSession(event: ChannelEvent, context: { tenant: string; agent: string }): InboundIntent | null
  attention?(event: ChannelEvent): Attention
  resolveScope(event: ChannelEvent): { scope: string; isDirectMessage: boolean }
  render(node: UINode, context: RenderContext): ChannelMessage | null
  /** Opts into final replies to a single verified inbound message in a bound direct chat. */
  renderPassiveReply?(
    node: Extract<UINode, { kind: 'assistant' }>,
    source: { sessionKey: string; chat: ChatTarget; commandId: string; content: ContentBlock[] },
  ): ChannelMessage | null
  /** Refuses an expired or terminal reply before sending or replaying it. */
  canSendPassiveReply?(target: ChatTarget, message: ChannelMessage): boolean
  send(target: ChatTarget, message: ChannelMessage): Promise<MessageRef>
  update(reference: MessageRef, message: ChannelMessage): Promise<void>
  react?(reference: MessageRef, emoji: string): Promise<void>
  renderApproval(request: ApprovalView, decisionKey?: string): ChannelMessage
  onApprovalAction(payload: ChannelEvent): ApprovalAction | null
  onSurfaceAction?(payload: ChannelEvent): ChannelSurfaceAction | null
  onSlotAction?(payload: ChannelEvent): SlotActionIntent | null
  credentialOf(event: ChannelEvent): ChannelCredential
  /** Rechecks whether the original group permits an assistant reply. */
  verifyGroupQuestion?(event: MessageEvent, signal: AbortSignal): Promise<boolean>
  /** Recent messages visible to the same group or topic, after platform authorization. */
  readGroupQuestionContext?(event: MessageEvent, signal: AbortSignal): Promise<string[]>
  syncDirectory?(options: { since?: string; signal: AbortSignal }): AsyncIterable<DirectoryEntry>
  capabilities(): ChannelCapabilities
  // Optional reads, each declared in `capabilities().read`. Messages have the shape of live events.
  // Lists are cursor-paged: an absent `cursor` in a result means the last page.
  fetchMessages?(chatId: string, ids: readonly string[]): Promise<MessageEvent[]>
  listThread?(
    chatId: string,
    threadId: string,
    opts: { cursor?: string; order: 'asc' | 'desc'; pageSize: number },
  ): Promise<{ events: MessageEvent[]; cursor?: string }>
  /** `start` and `end` are ISO times. */
  listHistory?(
    chatId: string,
    opts: { start: string; end: string; cursor?: string },
  ): Promise<{ events: MessageEvent[]; cursor?: string }>
  /** A typed chat may supply the ID used to derive its inbound route when it differs from the platform chat ID. */
  listChats?(opts: { cursor?: string }): Promise<{
    chats: { id: string; name?: string; chatType?: 'dm' | 'group'; routeId?: string }[]
    cursor?: string
  }>
  listMembers?(
    chatId: string,
    opts: { cursor?: string },
  ): Promise<{ members: { userId: string; displayName?: string }[]; cursor?: string }>
}

const SESSION_KEY_SEPARATOR = ':'

function sessionKeySegment(name: string, value: string): string {
  if (value.length === 0 || value.includes(SESSION_KEY_SEPARATOR)) {
    throw new Error(`session key segment ${name} invalid: ${JSON.stringify(value)}`)
  }
  return value
}

export function sessionKeyFor(input: {
  tenant: string
  agent: string
  channel: string
  chat: ChatRef
}): string {
  const scope = input.chat.type === 'dm' ? 'dm' : 'group'
  const base = [
    'agnes',
    sessionKeySegment('tenant', input.tenant),
    sessionKeySegment('agent', input.agent),
    sessionKeySegment('channel', input.channel),
    scope,
    sessionKeySegment('chat', input.chat.id),
  ].join(SESSION_KEY_SEPARATOR)

  if (input.chat.type !== 'thread') return base
  if (input.chat.threadId === undefined) {
    throw new Error('session key segment thread invalid: thread chat requires threadId')
  }
  return `${base}:thread:${sessionKeySegment('thread', input.chat.threadId)}`
}

export function whitelistCredential(
  credential: ChannelCredential,
  exposes: readonly string[],
): { cred: ChannelCredential; dropped: string[] } {
  const allowed = new Set(exposes)
  const kept: Array<[string, string]> = []
  const dropped: string[] = []

  // TypeBox's generated TRecord currently erases its index signature at some consumer sites.
  // The protocol schema still constrains every raw value to string, so narrow only that field here.
  const raw = (credential.raw ?? {}) as Record<string, string>
  for (const [key, value] of Object.entries(raw)) {
    if (allowed.has(key)) kept.push([key, value])
    else dropped.push(key)
  }

  return {
    cred: { ...credential, raw: Object.fromEntries(kept) },
    dropped,
  }
}
