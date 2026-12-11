// Local IM protocol simulator for evaluation item #30 (IM channel plugin).
//
// It never talks to a real IM service. It listens on 127.0.0.1 only and speaks the request / event shapes of
// the Feishu open platform as its public documentation describes them (schema 2.0 event envelopes,
// `im.message.receive_v1`, `card.action.trigger`, `im/v1/messages` send / reply / patch / list with
// `page_token` and `has_more`). All ids are synthetic.
//
// Two sides:
//   - platform side, used by the channel adapter plugin (sim/plugin/index.mjs):
//       POST  /open-apis/auth/v3/tenant_access_token/internal
//       GET   /open-apis/bot/v3/info
//       GET   /open-apis/im/v1/chats            GET /open-apis/im/v1/chats/:chat_id
//       POST  /open-apis/im/v1/messages?receive_id_type=chat_id
//       POST  /open-apis/im/v1/messages/:message_id/reply
//       PATCH /open-apis/im/v1/messages/:message_id
//       GET   /open-apis/im/v1/messages/:message_id
//       GET   /open-apis/im/v1/messages?container_id_type=chat|thread&container_id=…&start_time=…&end_time=…
//       GET   /sim/long-conn        newline-delimited JSON event stream (stands in for the long connection)
//       POST  /sim/long-conn/ack    { delivery_ids: [...] }
//   - control side, used by the replay runner in-process (the returned object) or over HTTP by a driver in
//     a container (POST /sim/control/<op>, GET /sim/control/snapshot).
//
// Redelivery rule (as the platform does for unacknowledged events): an event stays pending until it is
// acknowledged; when a connection opens, every pending event is sent again in its original order, with
// the same event_id, before anything newer.

import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

export const SIM_APP_ID = 'cli_sim_a1'
export const SIM_BOT_OPEN_ID = 'ou_bot_sim'
export const SIM_TENANT = 'tk_sim'

export type Envelope = {
  schema: '2.0'
  header: {
    event_id: string
    event_type: 'im.message.receive_v1' | 'card.action.trigger'
    create_time: string
    token: string
    app_id: string
    tenant_key: string
  }
  event: Record<string, unknown>
}

export type SimMessage = {
  message_id: string
  root_id: string
  parent_id: string
  thread_id: string
  msg_type: string
  create_time: string
  update_time: string
  deleted: boolean
  updated: boolean
  chat_id: string
  sender: { id: string; id_type: 'open_id' | 'app_id'; sender_type: 'user' | 'app'; tenant_key: string }
  body: { content: string }
  mentions?: unknown[]
  /** Simulator bookkeeping, not part of the wire shape. */
  _sim: { uuid?: string; sentAt: number; revisions: { at: number; content: string }[]; seq: number }
}

export type SimChat = { chat_id: string; name: string; chat_mode: 'p2p' | 'group'; p2p_open_id?: string }

type Delivery = {
  deliveryId: number
  envelope: Envelope
  submittedAt: number
  sentAt: number[]
  ackedAt?: number
}

export type RequestLog = {
  at: number
  method: string
  path: string
  query: Record<string, string>
  status: number
  note?: Record<string, unknown>
}

export type Simulator = Awaited<ReturnType<typeof startSimulator>>

const json = (response: ServerResponse, status: number, body: unknown): void => {
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(text)
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  if (chunks.length === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export async function startSimulator(options: { port: number; logFile?: string; pageSize?: number }) {
  const messages = new Map<string, SimMessage>()
  const order: string[] = []
  const chats = new Map<string, SimChat>()
  const deliveries: Delivery[] = []
  const requests: RequestLog[] = []
  const uuids = new Map<string, string>()
  const duplicateSends: { uuid: string; messageId: string; at: number }[] = []
  /** Per container: repeat this many items of the previous page at the start of the next one. */
  const pageOverlap = new Map<string, number>()
  const connections = new Set<ServerResponse>()
  const connectionLog: { at: number; event: 'open' | 'close' | 'refused' }[] = []
  let acceptConnections = true
  let dropAcks = false
  let messageSeq = 0
  let deliverySeq = 0
  const defaultPageSize = options.pageSize ?? 50

  const log = (row: Record<string, unknown>): void => {
    if (options.logFile) appendFileSync(options.logFile, `${JSON.stringify({ at: Date.now(), ...row })}\n`)
  }
  const note = (
    request: IncomingMessage,
    url: URL,
    status: number,
    extra?: Record<string, unknown>,
  ): void => {
    const row: RequestLog = {
      at: Date.now(),
      method: request.method ?? '',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      status,
      ...(extra ? { note: extra } : {}),
    }
    requests.push(row)
    log({ kind: 'request', ...row })
  }

  const wire = (message: SimMessage) => {
    const { _sim: _bookkeeping, ...shape } = message
    return shape
  }

  function addMessage(input: {
    chat_id: string
    msg_type: string
    content: string
    sender: SimMessage['sender']
    thread_id?: string
    root_id?: string
    parent_id?: string
    create_time?: string
    message_id?: string
    uuid?: string
    mentions?: unknown[]
  }): SimMessage {
    messageSeq += 1
    const now = Date.now()
    const id = input.message_id ?? `om_sim_${String(messageSeq).padStart(6, '0')}`
    const createTime = input.create_time ?? String(now)
    const message: SimMessage = {
      message_id: id,
      root_id: input.root_id ?? '',
      parent_id: input.parent_id ?? '',
      thread_id: input.thread_id ?? '',
      msg_type: input.msg_type,
      create_time: createTime,
      update_time: createTime,
      deleted: false,
      updated: false,
      chat_id: input.chat_id,
      sender: input.sender,
      body: { content: input.content },
      ...(input.mentions ? { mentions: input.mentions } : {}),
      _sim: {
        ...(input.uuid ? { uuid: input.uuid } : {}),
        sentAt: now,
        revisions: [{ at: now, content: input.content }],
        seq: messageSeq,
      },
    }
    messages.set(id, message)
    order.push(id)
    return message
  }

  const appSender: SimMessage['sender'] = {
    id: SIM_APP_ID,
    id_type: 'app_id',
    sender_type: 'app',
    tenant_key: SIM_TENANT,
  }

  function push(delivery: Delivery): void {
    for (const connection of connections) {
      delivery.sentAt.push(Date.now())
      connection.write(
        `${JSON.stringify({ type: 'event', delivery_id: delivery.deliveryId, payload: delivery.envelope })}\n`,
      )
      log({
        kind: 'deliver',
        deliveryId: delivery.deliveryId,
        eventId: delivery.envelope.header.event_id,
        attempt: delivery.sentAt.length,
      })
    }
  }

  function listContainer(url: URL): { status: number; body: unknown; extra: Record<string, unknown> } {
    const type = url.searchParams.get('container_id_type')
    const container = url.searchParams.get('container_id') ?? ''
    const start = url.searchParams.get('start_time')
    const end = url.searchParams.get('end_time')
    const sort = url.searchParams.get('sort_type') ?? 'ByCreateTimeAsc'
    const size = Math.max(1, Math.min(50, Number(url.searchParams.get('page_size') ?? defaultPageSize)))
    const token = url.searchParams.get('page_token') ?? ''
    if (type !== 'chat' && type !== 'thread')
      return { status: 400, body: { code: 230001, msg: 'invalid container_id_type' }, extra: {} }
    let rows = order
      .map((id) => messages.get(id) as SimMessage)
      .filter((message) =>
        type === 'chat'
          ? message.chat_id === container && message.thread_id === ''
          : message.thread_id === container,
      )
    // The platform takes the window in seconds.
    if (start) rows = rows.filter((message) => Number(message.create_time) >= Number(start) * 1000)
    if (end) rows = rows.filter((message) => Number(message.create_time) <= Number(end) * 1000 + 999)
    rows = rows.sort(
      (a, b) => Number(a.create_time) - Number(b.create_time) || a._sim.seq - b._sim.seq,
    )
    if (sort === 'ByCreateTimeDesc') rows.reverse()
    let offset = 0
    if (token) {
      const match = /^pt_(\d+)_([0-9a-f]{8})$/.exec(token)
      const digest = createHash('sha256')
        .update(`${type}:${container}:${start}:${end}:${sort}`)
        .digest('hex')
        .slice(0, 8)
      if (!match || match[2] !== digest)
        return { status: 400, body: { code: 230110, msg: 'invalid page_token' }, extra: { token } }
      offset = Number(match[1])
    }
    const overlap = token ? Math.min(pageOverlap.get(container) ?? 0, offset) : 0
    const from = offset - overlap
    const page = rows.slice(from, from + size)
    const next = from + size
    const hasMore = next < rows.length
    const digest = createHash('sha256')
      .update(`${type}:${container}:${start}:${end}:${sort}`)
      .digest('hex')
      .slice(0, 8)
    return {
      status: 200,
      body: {
        code: 0,
        msg: 'success',
        data: {
          has_more: hasMore,
          ...(hasMore ? { page_token: `pt_${next}_${digest}` } : {}),
          items: page.map(wire),
        },
      },
      extra: {
        container,
        containerType: type,
        pageToken: token,
        pageSize: size,
        returned: page.length,
        firstId: page[0]?.message_id,
        lastId: page.at(-1)?.message_id,
        hasMore,
        total: rows.length,
      },
    }
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    try {
      // ---- long connection ------------------------------------------------------------------
      if (request.method === 'GET' && path === '/sim/long-conn') {
        if (!acceptConnections) {
          connectionLog.push({ at: Date.now(), event: 'refused' })
          note(request, url, 503)
          json(response, 503, { code: 1, msg: 'gateway unavailable' })
          return
        }
        response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache' })
        response.write(`${JSON.stringify({ type: 'hello', app_id: SIM_APP_ID })}\n`)
        connections.add(response)
        connectionLog.push({ at: Date.now(), event: 'open' })
        log({ kind: 'connection', event: 'open' })
        response.on('close', () => {
          if (connections.delete(response)) {
            connectionLog.push({ at: Date.now(), event: 'close' })
            log({ kind: 'connection', event: 'close' })
          }
        })
        for (const delivery of deliveries) if (delivery.ackedAt === undefined) push(delivery)
        return
      }
      if (request.method === 'POST' && path === '/sim/long-conn/ack') {
        const body = await readBody(request)
        const ids = Array.isArray(body.delivery_ids) ? (body.delivery_ids as number[]) : []
        if (!dropAcks)
          for (const delivery of deliveries)
            if (ids.includes(delivery.deliveryId) && delivery.ackedAt === undefined)
              delivery.ackedAt = Date.now()
        log({ kind: 'ack', ids, dropped: dropAcks })
        json(response, 200, { code: 0 })
        return
      }
      // ---- control (for a driver outside this process) ------------------------------------------
      if (path.startsWith('/sim/control/')) {
        const op = path.slice('/sim/control/'.length)
        const body = request.method === 'POST' ? await readBody(request) : {}
        if (op === 'snapshot') return json(response, 200, control.snapshot())
        if (op === 'submit') {
          control.submit(body.envelope as Envelope)
          return json(response, 200, { ok: true })
        }
        if (op === 'user-message') {
          return json(response, 200, control.userMessage(body as never))
        }
        if (op === 'messages') {
          const chat = url.searchParams.get('chat_id') ?? ''
          return json(response, 200, {
            items: control.messagesIn(chat, url.searchParams.get('thread_id') ?? undefined),
          })
        }
        return json(response, 404, { code: 404 })
      }
      // ---- platform ---------------------------------------------------------------------------
      if (request.method === 'POST' && path === '/open-apis/auth/v3/tenant_access_token/internal') {
        note(request, url, 200)
        return json(response, 200, {
          code: 0,
          msg: 'ok',
          tenant_access_token: 't-sim-local',
          expire: 7200,
        })
      }
      if (request.method === 'GET' && path === '/open-apis/bot/v3/info') {
        note(request, url, 200)
        return json(response, 200, {
          code: 0,
          msg: 'ok',
          bot: { activate_status: 2, app_name: 'sim-bot', open_id: SIM_BOT_OPEN_ID },
        })
      }
      if (request.method === 'GET' && path === '/open-apis/im/v1/chats') {
        note(request, url, 200, { returned: chats.size })
        return json(response, 200, {
          code: 0,
          msg: 'success',
          data: {
            has_more: false,
            items: [...chats.values()].map(({ p2p_open_id: _owner, ...chat }) => chat),
          },
        })
      }
      const chatMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(path)
      if (request.method === 'GET' && chatMatch) {
        const chat = chats.get(decodeURIComponent(chatMatch[1] as string))
        note(request, url, chat ? 200 : 404)
        if (!chat) return json(response, 404, { code: 232006, msg: 'chat not found' })
        return json(response, 200, {
          code: 0,
          msg: 'success',
          data: { chat_mode: chat.chat_mode, name: chat.name },
        })
      }
      if (path === '/open-apis/im/v1/messages' && request.method === 'GET') {
        const result = listContainer(url)
        note(request, url, result.status, result.extra)
        return json(response, result.status, result.body)
      }
      if (path === '/open-apis/im/v1/messages' && request.method === 'POST') {
        const body = await readBody(request)
        const chatId = String(body.receive_id ?? '')
        const uuid = typeof body.uuid === 'string' && body.uuid ? body.uuid : undefined
        if (url.searchParams.get('receive_id_type') !== 'chat_id' || !chats.has(chatId)) {
          note(request, url, 400, { chatId })
          return json(response, 400, { code: 230002, msg: 'invalid receive_id' })
        }
        const known = uuid ? uuids.get(uuid) : undefined
        if (uuid && known) {
          duplicateSends.push({ uuid, messageId: known, at: Date.now() })
          note(request, url, 200, { chatId, messageId: known, uuid, deduplicated: true })
          return json(response, 200, { code: 0, msg: 'success', data: wire(messages.get(known) as SimMessage) })
        }
        const message = addMessage({
          chat_id: chatId,
          msg_type: String(body.msg_type ?? 'text'),
          content: String(body.content ?? ''),
          sender: appSender,
          ...(typeof body.thread_id === 'string' && body.thread_id ? { thread_id: body.thread_id } : {}),
          ...(uuid ? { uuid } : {}),
        })
        if (uuid) uuids.set(uuid, message.message_id)
        note(request, url, 200, {
          chatId,
          threadId: message.thread_id,
          messageId: message.message_id,
          msgType: message.msg_type,
          ...(uuid ? { uuid } : {}),
        })
        return json(response, 200, { code: 0, msg: 'success', data: wire(message) })
      }
      const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(path)
      if (request.method === 'POST' && replyMatch) {
        const parent = messages.get(decodeURIComponent(replyMatch[1] as string))
        const body = await readBody(request)
        if (!parent) {
          note(request, url, 404)
          return json(response, 404, { code: 230011, msg: 'message not found' })
        }
        const uuid = typeof body.uuid === 'string' && body.uuid ? body.uuid : undefined
        const known = uuid ? uuids.get(uuid) : undefined
        if (uuid && known) {
          duplicateSends.push({ uuid, messageId: known, at: Date.now() })
          note(request, url, 200, { messageId: known, uuid, deduplicated: true })
          return json(response, 200, { code: 0, msg: 'success', data: wire(messages.get(known) as SimMessage) })
        }
        const message = addMessage({
          chat_id: parent.chat_id,
          msg_type: String(body.msg_type ?? 'text'),
          content: String(body.content ?? ''),
          sender: appSender,
          thread_id: parent.thread_id,
          root_id: parent.root_id || parent.message_id,
          parent_id: parent.message_id,
          ...(uuid ? { uuid } : {}),
        })
        if (uuid) uuids.set(uuid, message.message_id)
        note(request, url, 200, {
          chatId: parent.chat_id,
          threadId: message.thread_id,
          parentId: parent.message_id,
          messageId: message.message_id,
          msgType: message.msg_type,
          ...(uuid ? { uuid } : {}),
        })
        return json(response, 200, { code: 0, msg: 'success', data: wire(message) })
      }
      const messageMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path)
      if (messageMatch && request.method === 'GET') {
        const message = messages.get(decodeURIComponent(messageMatch[1] as string))
        note(request, url, message ? 200 : 404)
        if (!message) return json(response, 404, { code: 230011, msg: 'message not found' })
        return json(response, 200, { code: 0, msg: 'success', data: { items: [wire(message)] } })
      }
      if (messageMatch && request.method === 'PATCH') {
        const message = messages.get(decodeURIComponent(messageMatch[1] as string))
        const body = await readBody(request)
        if (!message || message.sender.sender_type !== 'app') {
          note(request, url, 404)
          return json(response, 404, { code: 230011, msg: 'message not found' })
        }
        const now = Date.now()
        message.body = { content: String(body.content ?? '') }
        if (typeof body.msg_type === 'string') message.msg_type = body.msg_type
        message.updated = true
        message.update_time = String(now)
        message._sim.revisions.push({ at: now, content: message.body.content })
        note(request, url, 200, { messageId: message.message_id, revision: message._sim.revisions.length })
        return json(response, 200, { code: 0, msg: 'success', data: {} })
      }
      note(request, url, 404)
      json(response, 404, { code: 404, msg: 'not found' })
    } catch (error) {
      log({ kind: 'error', path, error: String(error) })
      if (!response.headersSent) json(response, 500, { code: 500, msg: 'simulator error' })
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', resolve)
  })

  const control = {
    baseUrl: `http://127.0.0.1:${options.port}`,
    addChat(chat: SimChat): void {
      chats.set(chat.chat_id, chat)
    },
    /** History that exists on the platform before the bot is asked about it. Never delivered as events. */
    preload(rows: Parameters<typeof addMessage>[0][]): SimMessage[] {
      return rows.map((row) => addMessage(row))
    },
    setPageOverlap(container: string, items: number): void {
      pageOverlap.set(container, items)
    },
    /** Queue an event envelope. It is sent at once when a connection is open, and again until acknowledged. */
    submit(envelope: Envelope): number {
      deliverySeq += 1
      const delivery: Delivery = { deliveryId: deliverySeq, envelope, submittedAt: Date.now(), sentAt: [] }
      deliveries.push(delivery)
      log({ kind: 'submit', deliveryId: delivery.deliveryId, eventId: envelope.header.event_id })
      push(delivery)
      return delivery.deliveryId
    },
    /** Send an already submitted event once more with the same event_id (a platform retry). */
    redeliver(eventId: string): void {
      const delivery = deliveries.find((row) => row.envelope.header.event_id === eventId)
      if (!delivery) throw new Error(`unknown event ${eventId}`)
      push(delivery)
    },
    /**
     * A user message: stored as a platform message and delivered as `im.message.receive_v1`. Returns the
     * envelope so a replay can redeliver it. `deliver: false` stores the message only.
     */
    userMessage(input: {
      event_id: string
      message_id: string
      chat_id: string
      open_id: string
      text: string
      create_time: string
      thread_id?: string
      root_id?: string
      parent_id?: string
      mention_bot?: boolean
      deliver?: boolean
    }): Envelope {
      const chat = chats.get(input.chat_id)
      if (!chat) throw new Error(`unknown chat ${input.chat_id}`)
      const mentions = input.mention_bot
        ? [{ key: '@_user_1', id: { open_id: SIM_BOT_OPEN_ID }, name: 'sim-bot', tenant_key: SIM_TENANT }]
        : []
      const text = input.mention_bot ? `@_user_1 ${input.text}` : input.text
      const content = JSON.stringify({ text })
      if (!messages.has(input.message_id))
        addMessage({
          chat_id: input.chat_id,
          msg_type: 'text',
          content,
          sender: { id: input.open_id, id_type: 'open_id', sender_type: 'user', tenant_key: SIM_TENANT },
          message_id: input.message_id,
          create_time: input.create_time,
          ...(input.thread_id ? { thread_id: input.thread_id } : {}),
          ...(input.root_id ? { root_id: input.root_id } : {}),
          ...(input.parent_id ? { parent_id: input.parent_id } : {}),
          ...(mentions.length ? { mentions } : {}),
        })
      const envelope: Envelope = {
        schema: '2.0',
        header: {
          event_id: input.event_id,
          event_type: 'im.message.receive_v1',
          create_time: input.create_time,
          token: 'v_sim_token',
          app_id: SIM_APP_ID,
          tenant_key: SIM_TENANT,
        },
        event: {
          sender: {
            sender_id: { open_id: input.open_id, union_id: `on_${input.open_id.slice(3)}`, user_id: '' },
            sender_type: 'user',
            tenant_key: SIM_TENANT,
          },
          message: {
            message_id: input.message_id,
            root_id: input.root_id ?? '',
            parent_id: input.parent_id ?? '',
            create_time: input.create_time,
            update_time: input.create_time,
            chat_id: input.chat_id,
            thread_id: input.thread_id ?? '',
            chat_type: chat.chat_mode,
            message_type: 'text',
            content,
            mentions,
          },
        },
      }
      if (input.deliver !== false) control.submit(envelope)
      return envelope
    },
    /** A click on a button of a card the bot sent, as `card.action.trigger`. */
    cardAction(input: {
      event_id: string
      open_id: string
      open_message_id: string
      open_chat_id: string
      value: unknown
      create_time?: string
      deliver?: boolean
    }): Envelope {
      const envelope: Envelope = {
        schema: '2.0',
        header: {
          event_id: input.event_id,
          event_type: 'card.action.trigger',
          create_time: input.create_time ?? String(Date.now()),
          token: 'v_sim_token',
          app_id: SIM_APP_ID,
          tenant_key: SIM_TENANT,
        },
        event: {
          operator: {
            tenant_key: SIM_TENANT,
            open_id: input.open_id,
            union_id: `on_${input.open_id.slice(3)}`,
          },
          token: `c-sim-${input.event_id}`,
          action: { value: input.value, tag: 'button' },
          host: 'im_message',
          context: { open_message_id: input.open_message_id, open_chat_id: input.open_chat_id },
        },
      }
      if (input.deliver !== false) control.submit(envelope)
      return envelope
    },
    /** Close the long connection. Events sent but not acknowledged stay pending. */
    dropConnection(): void {
      for (const connection of [...connections]) connection.destroy()
    },
    acceptConnections(value: boolean): void {
      acceptConnections = value
    },
    /** While set, acknowledgements are received and thrown away (the "ack was lost" case). */
    loseAcks(value: boolean): void {
      dropAcks = value
    },
    connected: (): boolean => connections.size > 0,
    pending: (): string[] =>
      deliveries.filter((row) => row.ackedAt === undefined).map((row) => row.envelope.header.event_id),
    message: (id: string): SimMessage | undefined => messages.get(id),
    messagesIn(chatId: string, threadId?: string): SimMessage[] {
      return order
        .map((id) => messages.get(id) as SimMessage)
        .filter(
          (message) =>
            message.chat_id === chatId && (threadId === undefined || message.thread_id === threadId),
        )
    },
    botMessages(): SimMessage[] {
      return order
        .map((id) => messages.get(id) as SimMessage)
        .filter((message) => message.sender.sender_type === 'app')
    },
    requests: (): RequestLog[] => requests,
    deliveries: () =>
      deliveries.map((row) => ({
        deliveryId: row.deliveryId,
        eventId: row.envelope.header.event_id,
        eventType: row.envelope.header.event_type,
        submittedAt: row.submittedAt,
        sentAt: [...row.sentAt],
        ...(row.ackedAt === undefined ? {} : { ackedAt: row.ackedAt }),
      })),
    snapshot() {
      return {
        chats: [...chats.values()],
        messages: order.map((id) => messages.get(id)),
        deliveries: control.deliveries(),
        requests,
        duplicateSends,
        connectionLog,
      }
    },
    close(): Promise<void> {
      for (const connection of [...connections]) connection.destroy()
      return new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
    },
  }
  return control
}
