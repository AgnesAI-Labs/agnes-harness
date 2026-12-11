// Channel adapter plugin for the local IM protocol simulator (evaluation item #30).
//
// It stands where a vendor adapter (for example the marketplace Feishu plugin) stands: it implements the
// public `ChannelAdapter` contract and is registered with `profileRuntime.registerChannel`. Its platform
// client talks only to a loopback simulator (sim/simulator.ts). Any other host is refused, so a wrong
// setting can never reach a real IM service.
//
// The runner writes `sim-config.json` next to this file before the package is installed:
//   { "baseUrl": "http://127.0.0.1:<port>", "instances": [ ...channel instances... ] }
import { readFileSync } from 'node:fs'

const settings = JSON.parse(readFileSync(new URL('./sim-config.json', import.meta.url), 'utf8'))

const manifest = {
  id: 'simim',
  displayName: 'Sim IM',
  version: '0.1.0',
  connection: { modes: ['stream'], default: 'stream' },
  capabilities: {
    edit: true,
    card: true,
    thread: true,
    attachment: false,
    reactions: false,
    typing: false,
    voice: false,
  },
  credentials: { required: [], optional: ['appSecret'], exposes: ['openId'] },
  limits: { textChars: 4000, cardBytes: 28000, editWindowMs: 0 },
  events: { supported: ['message', 'cardAction'] },
  directory: { supported: false, unit: 'dept' },
}

function loopback(baseUrl) {
  const url = new URL(baseUrl)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1')
    throw new Error('sim-im adapter only talks to a loopback simulator')
  return url.origin
}

const VERDICTS = { allow_once: 'allowed-once', allow_always: 'allowed-session', reject_once: 'rejected' }
const LABELS = { allow_once: '批准一次', allow_always: '本会话都批准', reject_once: '拒绝' }

function plain(blocks) {
  const parts = []
  for (const block of blocks) {
    if (block.kind === 'text') parts.push(block.markdown)
    else if (block.kind === 'link') parts.push(`${block.title}: ${block.url}`)
    else if (block.kind === 'file') parts.push(`[file: ${block.name}]`)
    else if (block.kind === 'table') parts.push([block.columns.join(' | '), ...block.rows.map((r) => r.join(' | '))].join('\n'))
  }
  return parts.join('\n\n')
}

/** One platform message per ChannelMessage: an interactive card when it has a card or approval, else text. */
function wireMessage(message) {
  const interactive = message.blocks.find((block) => block.kind === 'approval' || block.kind === 'card')
  if (!interactive) return { msg_type: 'text', content: JSON.stringify({ text: plain(message.blocks) || ' ' }) }
  const lead = plain(message.blocks)
  const elements = []
  if (lead) elements.push({ tag: 'div', text: { tag: 'lark_md', content: lead } })
  if (interactive.kind === 'approval') {
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: interactive.summary } })
    const actions = interactive.options
      .filter((option) => LABELS[option])
      .map((option) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: LABELS[option] },
        type: option === 'reject_once' ? 'danger' : 'primary',
        value: {
          k: 'appr',
          ...(interactive.decisionKey ? { d: interactive.decisionKey } : {}),
          ...(interactive.requestSeq !== undefined ? { q: interactive.requestSeq } : {}),
          v: option,
        },
      }))
    if (actions.length) elements.push({ tag: 'action', actions })
    return {
      msg_type: 'interactive',
      content: JSON.stringify({
        config: { update_multi: true },
        header: { title: { tag: 'plain_text', content: interactive.title }, template: 'orange' },
        elements,
      }),
    }
  }
  elements.push({ tag: 'div', text: { tag: 'lark_md', content: interactive.body } })
  if (interactive.actions?.length)
    elements.push({
      tag: 'action',
      actions: interactive.actions.map((action) => ({
        tag: 'button',
        text: { tag: 'plain_text', content: action.label },
        value: { k: 'slot', q: interactive.requestSeq, a: action.id },
      })),
    })
  return {
    msg_type: 'interactive',
    content: JSON.stringify({
      config: { update_multi: true },
      header: { title: { tag: 'plain_text', content: interactive.title } },
      elements,
    }),
  }
}

function createAdapter(config) {
  const base = loopback(config?.baseUrl ?? settings.baseUrl)
  const chatModes = new Map()
  let abort
  let epoch = 0
  let accountId = 'cli_sim_a1'
  let botOpenId = 'ou_bot_sim'

  async function call(method, path, body) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer t-sim-local' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || payload.code !== 0) {
      const error = new Error(`simulator ${method} ${path.split('?')[0]} failed: ${payload.code ?? response.status}`)
      error.code = payload.code
      throw error
    }
    return payload
  }

  async function chatMode(chatId) {
    const known = chatModes.get(chatId)
    if (known) return known
    const payload = await call('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`)
    chatModes.set(chatId, payload.data.chat_mode)
    return payload.data.chat_mode
  }

  function messageEvent(eventId, item, senderOpenId, senderType, mode, at) {
    let text = ''
    try {
      text = String(JSON.parse(item.content ?? item.body?.content ?? '{}').text ?? '')
    } catch {
      text = ''
    }
    const mentions = Array.isArray(item.mentions) ? item.mentions : []
    const mentionsBot = mentions.some((mention) => (mention.id?.open_id ?? mention.id) === botOpenId)
    for (const mention of mentions) if (mention.key) text = text.split(mention.key).join('').trim()
    const threadId = item.thread_id || undefined
    return {
      kind: 'message',
      eventId,
      accountId,
      messageId: item.message_id,
      chat:
        mode === 'p2p'
          ? { id: item.chat_id, type: 'dm' }
          : threadId
            ? { id: item.chat_id, type: 'thread', threadId }
            : { id: item.chat_id, type: 'group' },
      sender: {
        userId: senderOpenId,
        kind: senderType === 'app' ? 'bot' : 'user',
        raw: { openId: senderOpenId },
      },
      text,
      attachments: [],
      mentions: { bot: mentionsBot, replyToBot: false, quoteBot: false },
      ...(item.parent_id ? { quotedMessageId: item.parent_id } : {}),
      at: new Date(Number(at)).toISOString(),
    }
  }

  async function toEvent(envelope) {
    const header = envelope.header ?? {}
    if (header.app_id && header.app_id !== accountId) return null
    if (header.event_type === 'im.message.receive_v1') {
      const message = envelope.event.message
      chatModes.set(message.chat_id, message.chat_type)
      return messageEvent(
        header.event_id,
        message,
        envelope.event.sender.sender_id.open_id,
        envelope.event.sender.sender_type,
        message.chat_type,
        message.create_time,
      )
    }
    if (header.event_type === 'card.action.trigger') {
      const context = envelope.event.context ?? {}
      const mode = await chatMode(context.open_chat_id)
      // The callback names the card and its chat only. The thread comes from the card message itself.
      let threadId
      try {
        const payload = await call('GET', `/open-apis/im/v1/messages/${encodeURIComponent(context.open_message_id)}`)
        threadId = payload.data.items[0]?.thread_id || undefined
      } catch {
        threadId = undefined
      }
      const openId = envelope.event.operator.open_id
      return {
        kind: 'cardAction',
        eventId: header.event_id,
        accountId,
        chat:
          mode === 'p2p'
            ? { id: context.open_chat_id, type: 'dm' }
            : threadId
              ? { id: context.open_chat_id, type: 'thread', threadId }
              : { id: context.open_chat_id, type: 'group' },
        sender: { userId: openId, kind: 'user', raw: { openId } },
        cardBizId: context.open_message_id,
        value: JSON.stringify(envelope.event.action?.value ?? {}),
        at: new Date(Number(header.create_time) || Date.now()).toISOString(),
      }
    }
    return null
  }

  async function stream(options, myEpoch, controller) {
    let first = true
    while (myEpoch === epoch && !controller.signal.aborted) {
      try {
        const response = await fetch(`${base}/sim/long-conn?app_id=${accountId}`, { signal: controller.signal })
        if (!response.ok || !response.body) throw new Error('long connection refused')
        options.onStateChange?.({ status: 'connected', accountId })
        first = false
        const decoder = new TextDecoder()
        let pending = ''
        for await (const chunk of response.body) {
          pending += decoder.decode(chunk, { stream: true })
          let newline = pending.indexOf('\n')
          while (newline >= 0) {
            const line = pending.slice(0, newline).trim()
            pending = pending.slice(newline + 1)
            newline = pending.indexOf('\n')
            if (!line) continue
            const frame = JSON.parse(line)
            if (frame.type !== 'event') continue
            const event = await toEvent(frame.payload).catch(() => null)
            if (myEpoch !== epoch || controller.signal.aborted) return
            if (event) options.onEvent(event)
            // Acknowledge after hand-off, as a long-connection client does.
            await call('POST', '/sim/long-conn/ack', { delivery_ids: [frame.delivery_id] }).catch(() => undefined)
          }
        }
      } catch {
        // fall through to the retry below
      }
      if (myEpoch !== epoch || controller.signal.aborted) return
      if (!first) options.onStateChange?.({ status: 'reconnecting', code: 'connection-lost' })
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }

  const page = async (query, cursor) => {
    const params = new URLSearchParams(query)
    if (cursor) params.set('page_token', cursor)
    const payload = await call('GET', `/open-apis/im/v1/messages?${params.toString()}`)
    const events = []
    for (const item of payload.data.items ?? []) {
      const mode = await chatMode(item.chat_id)
      events.push(
        messageEvent(`history:${item.message_id}`, item, item.sender.id, item.sender.sender_type, mode, item.create_time),
      )
    }
    return { events, ...(payload.data.has_more && payload.data.page_token ? { cursor: payload.data.page_token } : {}) }
  }

  const adapter = {
    manifest,
    async connect(options) {
      epoch += 1
      abort?.abort()
      if (options.signal.aborted) return
      const myEpoch = epoch
      const controller = new AbortController()
      abort = controller
      options.signal.addEventListener('abort', () => controller.abort(), { once: true })
      await call('POST', '/open-apis/auth/v3/tenant_access_token/internal', { app_id: accountId })
      const bot = await call('GET', '/open-apis/bot/v3/info')
      botOpenId = bot.bot.open_id
      options.onStateChange?.({ status: 'connecting', accountId })
      void stream(options, myEpoch, controller)
      options.log.info('sim-im adapter connected')
    },
    async disconnect() {
      epoch += 1
      abort?.abort()
      abort = undefined
    },
    toSession(event, context) {
      if (event.kind !== 'message' || !event.text.trim()) return null
      const scope = event.chat.type === 'dm' ? 'dm' : 'group'
      const key = ['agnes', context.tenant, context.agent, manifest.id, scope, event.chat.id]
      if (event.chat.type === 'thread') key.push('thread', event.chat.threadId)
      return {
        sessionKey: key.join(':'),
        credential: adapter.credentialOf(event),
        eventId: event.eventId,
        messageId: event.messageId,
        content: [{ type: 'text', text: event.text }],
        kind: 'message',
      }
    },
    resolveScope(event) {
      return { scope: event.chat.id, isDirectMessage: event.chat.type === 'dm' }
    },
    render(node) {
      if (node.kind === 'assistant') return node.text ? { blocks: [{ kind: 'text', markdown: node.text }] } : null
      return null
    },
    async send(target, message) {
      const wire = wireMessage(message)
      const uuid = target.deliveryKey ? { uuid: target.deliveryKey.slice(0, 512) } : {}
      let payload
      if (message.replyTo?.messageId) {
        payload = await call('POST', `/open-apis/im/v1/messages/${encodeURIComponent(message.replyTo.messageId)}/reply`, {
          ...wire,
          ...uuid,
        })
      } else {
        payload = await call('POST', '/open-apis/im/v1/messages?receive_id_type=chat_id', {
          receive_id: target.chatId,
          ...(target.threadId ? { thread_id: target.threadId } : {}),
          ...wire,
          ...uuid,
        })
      }
      const mode = await chatMode(target.chatId).catch(() => undefined)
      return {
        chatId: target.chatId,
        messageId: payload.data.message_id,
        accountId,
        ...(mode ? { chatType: mode === 'p2p' ? 'dm' : 'group' } : {}),
      }
    },
    async update(reference, message) {
      await call('PATCH', `/open-apis/im/v1/messages/${encodeURIComponent(reference.messageId)}`, wireMessage(message))
    },
    renderApproval(request, decisionKey) {
      const key = decisionKey ?? request.decisionKey
      return {
        blocks: [
          {
            kind: 'approval',
            title: '需要审批',
            summary: request.summary,
            risk: request.risk,
            options: request.options,
            ...(key !== undefined ? { decisionKey: key } : {}),
            ...(request.requestSeq !== undefined ? { requestSeq: request.requestSeq } : {}),
            ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
          },
        ],
      }
    },
    onApprovalAction(event) {
      if (event.kind !== 'cardAction') return null
      let value
      try {
        value = JSON.parse(event.value)
      } catch {
        return null
      }
      if (!value || value.k !== 'appr' || !VERDICTS[value.v]) return null
      const approverCredential = adapter.credentialOf(event)
      if (typeof value.d === 'string') return { decisionKey: value.d, verdict: VERDICTS[value.v], approverCredential }
      if (Number.isSafeInteger(value.q) && value.q >= 1)
        return { requestSeq: value.q, verdict: VERDICTS[value.v], approverCredential }
      return null
    },
    credentialOf(event) {
      return {
        kind: 'channel',
        channel: manifest.id,
        accountId: event.accountId,
        userId: event.sender.userId,
        chatId: event.chat.id,
        chatType: event.chat.type,
        raw: { openId: event.sender.userId },
      }
    },
    capabilities() {
      return { ...manifest.capabilities, read: { messages: true, threads: true, history: true, chats: true } }
    },
    async fetchMessages(chatId, ids) {
      const events = []
      for (const id of ids) {
        const payload = await call('GET', `/open-apis/im/v1/messages/${encodeURIComponent(id)}`)
        const item = payload.data.items[0]
        if (item && item.chat_id === chatId)
          events.push(
            messageEvent(`history:${item.message_id}`, item, item.sender.id, item.sender.sender_type, await chatMode(chatId), item.create_time),
          )
      }
      return events
    },
    listThread(_chatId, threadId, opts) {
      return page(
        {
          container_id_type: 'thread',
          container_id: threadId,
          sort_type: opts.order === 'desc' ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc',
          page_size: String(Math.min(50, opts.pageSize)),
        },
        opts.cursor,
      )
    },
    listHistory(chatId, opts) {
      return page(
        {
          container_id_type: 'chat',
          container_id: chatId,
          start_time: String(Math.floor(Date.parse(opts.start) / 1000)),
          end_time: String(Math.floor(Date.parse(opts.end) / 1000)),
          sort_type: 'ByCreateTimeAsc',
          page_size: '50',
        },
        opts.cursor,
      )
    },
    async listChats() {
      const payload = await call('GET', '/open-apis/im/v1/chats')
      return {
        chats: (payload.data.items ?? []).map((chat) => ({
          id: chat.chat_id,
          name: chat.name,
          chatType: chat.chat_mode === 'p2p' ? 'dm' : 'group',
        })),
      }
    },
  }
  return adapter
}

export const main = {
  inject: ['profileRuntime', 'services', 'providers'],
  apply(ctx) {
    if (!ctx.profileRuntime.registerChannel) throw new Error('Channel bridge unavailable in this AGH build')
    ctx.profileRuntime.registerChannel(
      { id: manifest.id, version: '1.0.0', manifest, create: ({ config }) => createAdapter(config) },
      { instances: settings.instances },
    )
  },
}
