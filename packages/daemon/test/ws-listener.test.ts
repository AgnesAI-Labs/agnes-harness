import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { connect as connectTcp } from 'node:net'
import { rpcError } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import type { RpcEndpoint } from '../src/local/endpoint.js'
import { listenWebSocket, WS_MAX_MESSAGE_BYTES } from '../src/supervisor/ws.js'

type Message = Parameters<RpcEndpoint['handle']>[0]

function tls(): { cert: string; key: string } {
  return {
    cert: readFileSync(
      new URL('../../../tools/test-fixtures/tls/localhost-cert.pem', import.meta.url),
      'utf8',
    ),
    key: readFileSync(new URL('../../../tools/test-fixtures/tls/localhost-key.pem', import.meta.url), 'utf8'),
  }
}

const endpoint = (): RpcEndpoint => ({
  async handle(message) {
    if (!('id' in message) || message.id === undefined) return undefined
    if ('method' in message && message.method === 'echo')
      return { jsonrpc: '2.0', id: message.id, result: message.params }
    return { jsonrpc: '2.0', id: message.id, result: { accepted: true } }
  },
  notifications: (async function* () {})(),
  async close() {},
})

const connect = (url: string, token: string): Promise<WebSocket> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      rejectUnauthorized: false,
      headers: { Authorization: `Bearer ${token}` },
    })
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })

const within = <T>(promise: Promise<T>, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 1_000)
    timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

describe('daemon WebSocket listener', () => {
  it('requires the lifecycle bearer, permits reconnect and disconnects an oversized message', async () => {
    const material = tls()
    const listener = await listenWebSocket({
      addr: '127.0.0.1:0',
      ...material,
      token: 'test-lifecycle-token',
      endpoint: () => ({ endpoint: endpoint(), onClose() {} }),
    })
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(listener.url, { rejectUnauthorized: false })
        socket.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0))
        socket.once('error', reject)
      })
      expect(status).toBe(401)

      const browser = await new Promise<WebSocket>((resolve, reject) => {
        const socket = new WebSocket(listener.url, ['agnes-v1', 'agnes-bearer.test-lifecycle-token'], {
          rejectUnauthorized: false,
        })
        socket.once('open', () => resolve(socket))
        socket.once('error', reject)
      })
      expect(browser.protocol).toBe('agnes-v1')
      browser.close()

      const first = await connect(listener.url, 'test-lifecycle-token')
      const reply = new Promise<string>((resolve) =>
        first.once('message', (data) => resolve(data.toString())),
      )
      first.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))
      expect(JSON.parse(await reply)).toMatchObject({ result: { accepted: true } })
      const large = 'x'.repeat(14 * 1024 * 1024)
      const echoed = once(first, 'message')
      first.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'echo', params: { image: large } }))
      expect(JSON.parse(String((await echoed)[0])).result.image).toBe(large)
      first.close()

      const second = await connect(listener.url, 'test-lifecycle-token')
      const closed = new Promise<number>((resolve) => second.once('close', (code) => resolve(code)))
      second.send('x'.repeat(WS_MAX_MESSAGE_BYTES + 1))
      expect(await closed).toBe(1009)

      const admitted = await connect(listener.url, 'test-lifecycle-token')
      const address = new URL(listener.url)
      const badPeer = connectTcp({ host: address.hostname, port: Number(address.port) })
      badPeer.on('error', () => undefined)
      await within(once(badPeer, 'connect'), 'bad peer connect')
      await listener.stopAccepting()

      const replyAfterStop = once(admitted, 'message')
      admitted.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }))
      expect(JSON.parse(String((await within(replyAfterStop, 'reply after stop'))[0]))).toMatchObject({
        result: { accepted: true },
      })
      const admittedClosed = once(admitted, 'close')
      const closing = listener.close()
      expect(listener.close()).toBe(closing)
      await within(closing, 'listener close')
      await within(admittedClosed, 'admitted close')
      badPeer.destroy()
    } finally {
      await listener.close()
    }
  })
})

it.each(['pending requests', 'oversized reply'])('bounds total bytes for %s', async (mode) => {
  let oversized: Message | undefined
  const finished = vi.fn<(message: Message, sent: boolean) => void>()
  let started!: () => void
  const handling = new Promise<void>((resolve) => {
    started = resolve
  })
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const listener = await listenWebSocket({
    addr: '127.0.0.1:0',
    ...tls(),
    token: 'test-byte-budget',
    endpoint: () => ({
      endpoint: {
        async handle(_message: Message) {
          started()
          if (mode === 'oversized reply') {
            oversized = { jsonrpc: '2.0', id: 1, result: 'x'.repeat(WS_MAX_MESSAGE_BYTES + 1) }
            return oversized
          }
          await held
          return undefined
        },
        async handleForSend(message: Message) {
          return this.handle(message)
        },
        finishSend: finished,
        notifications: (async function* () {})(),
        async close() {
          release()
        },
      },
      onClose() {},
    }),
  })
  try {
    const socket = await connect(listener.url, 'test-byte-budget')
    const closed = once(socket, 'close')
    socket.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'held',
        params: { data: 'x'.repeat(Math.ceil(WS_MAX_MESSAGE_BYTES / 2)) },
      }),
    )
    await handling
    if (mode === 'pending requests')
      socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'held',
          params: { data: 'x'.repeat(Math.ceil(WS_MAX_MESSAGE_BYTES / 2)) },
        }),
      )
    expect((await closed)[0]).toBe(1013)
    if (mode === 'oversized reply') {
      expect(finished).toHaveBeenCalledExactlyOnceWith(oversized, false)
      expect(finished.mock.calls[0]?.[0]).toBe(oversized)
    } else expect(finished).not.toHaveBeenCalled()
  } finally {
    release()
    await listener.close()
  }
})

it.each(['accepted', 'revoked', 'disconnected'])(
  'settles a WebSocket opening response when it is %s',
  async (mode) => {
    const original = { jsonrpc: '2.0', id: 1, result: { text: 'synthetic opening' } } as const
    let prepared!: () => void
    const preparing = new Promise<void>((resolve) => {
      prepared = resolve
    })
    let allowWrite!: () => void
    const delay = new Promise<void>((resolve) => {
      allowWrite = resolve
    })
    let markClosed!: () => void
    const serverClosed = new Promise<void>((resolve) => {
      markClosed = resolve
    })
    let revoked = false
    const finished = vi.fn<(message: Message, sent: boolean) => void>()
    const ep = {
      ...endpoint(),
      async handle() {
        prepared()
        await delay
        return original
      },
      async handleForSend() {
        return this.handle()
      },
      beforeSend(message: Message): Message {
        if (message === original && revoked)
          return { jsonrpc: '2.0', id: 1, error: rpcError('CAPABILITY_DENIED') }
        return message
      },
      finishSend: finished,
    }
    const token = 'test-opening-response'
    const listener = await listenWebSocket({
      addr: '127.0.0.1:0',
      ...tls(),
      token,
      endpoint: () => ({ endpoint: ep, onClose: markClosed }),
    })
    try {
      const client = await connect(listener.url, token)
      client.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: '_agnes/v1/session.projectUIOpening' }))
      await within(preparing, 'a prepared opening')
      if (mode === 'disconnected') {
        client.terminate()
        await within(serverClosed, 'the server-side close')
        allowWrite()
      } else {
        const incoming = once(client, 'message')
        revoked = mode === 'revoked'
        allowWrite()
        const response = JSON.parse(String((await within(incoming, 'the opening response'))[0]))
        if (revoked) expect(response).toMatchObject({ id: 1, error: { code: -32006 } })
        else expect(response).toEqual(original)
      }
      await vi.waitFor(() =>
        expect(finished.mock.calls.map(([, sent]) => sent)).toEqual([mode === 'accepted']),
      )
      expect(finished.mock.calls[0]?.[0]).toBe(original)
    } finally {
      allowWrite()
      await listener.close()
    }
  },
)

it('local Web needs no secret: it admits the page origin and non-browser clients, and refuses cross-site pages and rebinding hosts', async () => {
  let opened = 0
  const origin = 'http://127.0.0.1:4177'
  const listener = await listenWebSocket({
    addr: '127.0.0.1:0',
    localOrigin: origin,
    token: 'test-local-token',
    endpoint: () => {
      opened++
      return { endpoint: endpoint(), onClose() {} }
    },
  })
  const port = new URL(listener.url).port
  const upgrade = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(listener.url, ['agnes-v1'], { headers })
      socket.once('unexpected-response', (_req, response) => {
        response.resume()
        resolve(response.statusCode ?? 0)
      })
      socket.once('open', () => {
        socket.close()
        resolve(101)
      })
      socket.once('error', reject)
    })
  try {
    // The Web page itself, under any loopback name for its port, with no token or ticket.
    expect(await upgrade({ Origin: origin })).toBe(101)
    expect(await upgrade({ Origin: 'http://localhost:4177' })).toBe(101)
    expect(await upgrade({ Origin: origin, Host: `localhost:${port}` })).toBe(101)
    // No Origin: a CLI or other local process, which is the user's own.
    expect(await upgrade({})).toBe(101)
    expect(opened).toBe(4)
    // A page on another site, another local port, an opaque origin, or https.
    expect(await upgrade({ Origin: 'http://evil.example' })).toBe(403)
    expect(await upgrade({ Origin: 'http://127.0.0.1:9999' })).toBe(403)
    expect(await upgrade({ Origin: 'null' })).toBe(403)
    expect(await upgrade({ Origin: 'https://127.0.0.1:4177' })).toBe(403)
    // DNS rebinding: a foreign name resolving to loopback, even with a matching port or Origin.
    expect(await upgrade({ Origin: origin, Host: `evil.example:${port}` })).toBe(403)
    expect(await upgrade({ Host: `evil.example:${port}` })).toBe(403)
    expect(await upgrade({ Origin: origin, Host: 'evil.example' })).toBe(403)
    expect(await upgrade({ Origin: origin, Host: '127.0.0.1:1' })).toBe(403)
    expect(opened).toBe(4)
  } finally {
    await listener.close()
  }
})

it('local identity mode cannot listen on a public address or trust a non-loopback origin', async () => {
  for (const [addr, origin] of [
    ['0.0.0.0:0', 'http://127.0.0.1:4177'],
    ['127.0.0.1:0', 'http://evil.example'],
  ]) {
    await expect(
      listenWebSocket({
        addr: addr as string,
        localOrigin: origin as string,
        token: 'test-token',
        endpoint: () => ({ endpoint: endpoint(), onClose() {} }),
      }),
    ).rejects.toThrow('literal loopback')
  }
})
