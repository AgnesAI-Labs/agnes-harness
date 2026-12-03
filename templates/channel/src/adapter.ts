import type {
  ApprovalAction,
  ApprovalView,
  ChannelAdapter,
  ChannelCapabilities,
  ChannelCredential,
  ChannelEvent,
  ChannelManifest,
  ChannelMessage,
  ChannelProvider,
  ChatTarget,
  ConnectOptions,
  InboundIntent,
  MessageRef,
  RenderContext,
} from '@agnes/plugin-runtime/channel-contract'
import {
  safeFetchPublicMedia,
  sessionKeyFor,
  splitChannelText,
  whitelistCredential,
} from '@agnes/plugin-runtime/channel-contract'
import type { ContentBlock, JsonValue, UINode } from '@agnes/protocol'
import manifestJson from './channel-manifest.json' with { type: 'json' }

export interface StarterGatewayConnection {
  sendText(target: ChatTarget, text: string): Promise<MessageRef>
  listChats?(opts: { cursor?: string }): Promise<{ chats: { id: string; name?: string }[]; cursor?: string }>
  close(): Promise<void> | void
}

export interface StarterGateway {
  connect(input: {
    credentials: Record<string, string>
    config: JsonValue
    signal: AbortSignal
    onMessage: (event: ChannelEvent) => void
  }): Promise<StarterGatewayConnection>
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024

/** Download a verified public HTTPS attachment with SSRF filtering, IP pinning, and a byte cap. */
export async function downloadAttachmentBytes(
  url: string,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; mime: string }> {
  return safeFetchPublicMedia(url, { maxBytes: MAX_ATTACHMENT_BYTES, signal })
}

/** Replace this placeholder gateway with your real platform stream/WebSocket client. */
function createPlaceholderGateway(): StarterGateway {
  let seq = 0
  return {
    async connect() {
      return {
        async sendText(target) {
          return {
            chatId: target.chatId,
            messageId: `msg-${++seq}`,
            ...(target.accountId !== undefined ? { accountId: target.accountId } : {}),
            ...(target.chatType !== undefined ? { chatType: target.chatType } : {}),
          }
        },
        async listChats() {
          return { chats: [] }
        },
        close() {},
      }
    },
  }
}

function renderMessageText(message: ChannelMessage): string {
  const parts: string[] = []
  for (const block of message.blocks) {
    if (block.kind === 'text') parts.push(block.markdown)
    else if (block.kind === 'card') parts.push(`**${block.title}**\n${block.body}`)
    else if (block.kind === 'approval') parts.push(`[${block.title}] ${block.summary}`)
    else if (block.kind === 'link') parts.push(`${block.title}: ${block.url}`)
    else if (block.kind === 'file') parts.push(`[file: ${block.name}]`)
  }
  return parts.join('\n\n').trim() || '(empty message)'
}

export function createChannelAdapter(input: {
  manifest: ChannelManifest
  config: JsonValue
  gateway: StarterGateway
}): ChannelAdapter {
  const { manifest, config, gateway } = input
  let epoch = 0
  let connection: StarterGatewayConnection | undefined
  let connectionAbort: AbortController | undefined
  let callerSignal: AbortSignal | undefined
  let onCallerAbort: (() => void) | undefined

  const detach = async (): Promise<void> => {
    epoch += 1
    if (callerSignal && onCallerAbort) {
      callerSignal.removeEventListener('abort', onCallerAbort)
    }
    callerSignal = undefined
    onCallerAbort = undefined
    connectionAbort?.abort()
    connectionAbort = undefined
    const active = connection
    connection = undefined
    await active?.close()
  }

  const adapter: ChannelAdapter = {
    manifest,

    async connect(options: ConnectOptions): Promise<void> {
      const startEpoch = epoch
      await detach()
      if (options.signal.aborted) {
        options.signal.throwIfAborted()
        throw new DOMException('Aborted', 'AbortError')
      }
      if (epoch !== startEpoch + 1) return
      const myEpoch = ++epoch
      const controller = new AbortController()
      const handleAbort = () => {
        if (myEpoch === epoch) void detach().catch(() => undefined)
      }
      callerSignal = options.signal
      onCallerAbort = handleAbort
      connectionAbort = controller
      options.signal.addEventListener('abort', handleAbort, { once: true })

      let opened: StarterGatewayConnection
      try {
        opened = await gateway.connect({
          credentials: options.credentials,
          config,
          signal: controller.signal,
          onMessage: (event) => {
            // Epoch fence: ignore any late event from a disconnected or aborted connection.
            if (myEpoch !== epoch || controller.signal.aborted || options.signal.aborted) return
            options.onEvent(event)
          },
        })
      } catch (error) {
        options.signal.removeEventListener('abort', handleAbort)
        if (myEpoch === epoch) {
          callerSignal = undefined
          onCallerAbort = undefined
          connectionAbort = undefined
          controller.abort()
        }
        throw error
      }
      if (myEpoch !== epoch || controller.signal.aborted || options.signal.aborted) {
        options.signal.removeEventListener('abort', handleAbort)
        if (myEpoch === epoch) {
          callerSignal = undefined
          onCallerAbort = undefined
          connectionAbort = undefined
          controller.abort()
        }
        await opened.close()
        if (options.signal.aborted) {
          options.signal.throwIfAborted()
          throw new DOMException('Aborted', 'AbortError')
        }
        return
      }
      connection = opened
      options.log.info('channel adapter connected', { channel: manifest.id })
    },

    async disconnect(): Promise<void> {
      await detach()
    },

    toSession(event: ChannelEvent, context: { tenant: string; agent: string }): InboundIntent | null {
      if (event.kind !== 'message') return null
      const content: ContentBlock[] = []
      if (event.text.trim().length > 0) {
        content.push({ type: 'text', text: event.text })
      }
      for (const attachment of event.attachments) {
        if (!attachment.bytes) continue
        const data = Buffer.from(attachment.bytes).toString('base64')
        if (attachment.mime === 'image/png' || attachment.mime === 'image/jpeg') {
          content.push({ type: 'image', mimeType: attachment.mime, data })
        } else {
          content.push({ type: 'file', name: attachment.name, mimeType: attachment.mime, data })
        }
      }
      if (content.length === 0) return null
      return {
        sessionKey: sessionKeyFor({
          tenant: context.tenant,
          agent: context.agent,
          channel: manifest.id,
          chat: event.chat,
        }),
        credential: adapter.credentialOf(event),
        eventId: event.eventId,
        messageId: event.messageId,
        content,
        kind: 'message',
      }
    },

    resolveScope(event: ChannelEvent): { scope: string; isDirectMessage: boolean } {
      return { scope: event.chat.id, isDirectMessage: event.chat.type === 'dm' }
    },

    render(node: UINode, _context: RenderContext): ChannelMessage | null {
      if (node.kind === 'assistant') return { blocks: [{ kind: 'text', markdown: node.text }] }
      if (node.kind === 'approval') {
        const options = (node.options as readonly string[]).filter(
          (opt): opt is ApprovalView['options'][number] =>
            opt === 'allow_once' ||
            opt === 'allow_always' ||
            opt === 'reject_once' ||
            opt === 'reject_always',
        )
        return adapter.renderApproval({
          summary: node.summary,
          risk: node.risk,
          options,
          ...(node.requestSeq !== undefined ? { requestSeq: node.requestSeq } : {}),
          ...(node.expiresAt !== undefined ? { expiresAt: node.expiresAt } : {}),
        })
      }
      return null
    },

    async send(target: ChatTarget, message: ChannelMessage): Promise<MessageRef> {
      if (!connection) throw new Error('Channel adapter is not connected')
      const chunks = splitChannelText(renderMessageText(message), manifest.limits.textChars)
      let lastRef: MessageRef | undefined
      for (const chunk of chunks.length > 0 ? chunks : ['']) {
        lastRef = await connection.sendText(target, chunk)
      }
      if (!lastRef) throw new Error('Channel send produced no message receipt')
      return lastRef
    },

    async update(_reference: MessageRef, _message: ChannelMessage): Promise<void> {
      throw new Error('Message editing is not supported by this channel adapter')
    },

    renderApproval(request: ApprovalView): ChannelMessage {
      return {
        blocks: [
          {
            kind: 'text',
            markdown: `Approval required (${request.risk}): ${request.summary}\nReview and respond in Agnes Harness.`,
          },
        ],
      }
    },

    onApprovalAction(_payload: ChannelEvent): ApprovalAction | null {
      return null
    },

    credentialOf(event: ChannelEvent): ChannelCredential {
      const credential: ChannelCredential = {
        kind: 'channel',
        channel: manifest.id,
        accountId: event.accountId,
        userId: event.sender.userId,
        chatId: event.chat.id,
        chatType: event.chat.type,
        ...(event.sender.unionId !== undefined ? { unionId: event.sender.unionId } : {}),
        ...(event.sender.displayName !== undefined ? { displayName: event.sender.displayName } : {}),
        raw: event.sender.raw,
      }
      return whitelistCredential(credential, manifest.credentials.exposes).cred
    },

    capabilities(): ChannelCapabilities {
      return {
        ...manifest.capabilities,
        read: { chats: true },
      }
    },

    async listChats(opts: { cursor?: string }) {
      if (!connection?.listChats) return { chats: [] }
      return connection.listChats(opts)
    },
  }

  return adapter
}

export function createChannelProvider(gateway: StarterGateway = createPlaceholderGateway()): ChannelProvider {
  const manifest = manifestJson as ChannelManifest
  return {
    id: manifest.id,
    version: manifest.version,
    manifest,
    create({ config }) {
      return createChannelAdapter({ manifest, config, gateway })
    },
  }
}
