import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerSessionSharing, ShareStore } from '@agnes/daemon-rpc/local/methods/session-share'
import { MAX_FRAME_BYTES } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { openTestHost, say } from '../../daemon-rpc/test/host.js'
import { LocalEndpoint, type RpcEndpoint } from '../src/local/endpoint.js'
import { bindConnection } from '../src/supervisor/connection.js'
import { encodeFrame, JsonlDecoder } from '../src/supervisor/framing.js'
import { listenUnix } from '../src/supervisor/socket.js'
import { localSocketPath } from './local-socket-path.js'

type Message = Parameters<RpcEndpoint['handle']>[0]

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})
const init = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } },
}
async function wire(ep: RpcEndpoint) {
  const root = mkdtempSync(join(tmpdir(), 'agnes-wire-'))
  let closed: Promise<void> | undefined
  let closes = 0
  const server = await listenUnix(localSocketPath(join(root, 'd.sock')), (s) => {
    closed = bindConnection(s, ep, {
      onClose() {
        closes++
      },
    }).closed
  })
  const client = connect(localSocketPath(join(root, 'd.sock')))
  const decoder = new JsonlDecoder()
  const frames: unknown[] = []
  const waiting: Array<(v: unknown) => void> = []
  client.on('data', (bytes: Buffer) => {
    for (const frame of decoder.feed(bytes)) {
      frames.push(frame)
      waiting.shift()?.(frame)
    }
  })
  client.on('error', () => {})
  await once(client, 'connect')
  cleanups.push(async () => {
    client.destroy()
    await server.close()
    await closed
    rmSync(root, { recursive: true, force: true })
  })
  let cursor = 0
  const next = async (): Promise<Record<string, unknown>> => {
    const frame =
      cursor < frames.length ? frames[cursor] : await new Promise<unknown>((resolve) => waiting.push(resolve))
    cursor++
    return frame as Record<string, unknown>
  }
  const response = async (id: number) => {
    for (;;) {
      const f = await next()
      if (f.id === id) return f
    }
  }
  return { client, next, response, frames, closeCount: () => closes }
}
function endpoint() {
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'local' })
  ep.register('initialize', async (_, cx) => {
    cx.conn.initialized = true
    return { protocolVersion: 1, agentCapabilities: {} }
  })
  return ep
}
it('checks a prepared share response at the Unix socket write after a concurrent revocation', async () => {
  const ep = endpoint()
  Object.assign(ep.conn, { initialized: true, authKind: 'jwt', credentialKind: 'jwt' })
  const store = new ShareStore(Date.now)
  try {
    const { snapshot, token } = store.create('owned', [], 3600)
    registerSessionSharing(ep, store, {
      registry: {
        require: () => {
          throw Error('unused')
        },
      },
      workspaceRoot: () => undefined,
      extraRoots: () => [],
      owner: () => {
        throw Error('unused')
      },
    })
    let markPrepared!: () => void, allowWrite!: () => void
    const prepared = new Promise<void>((resolve) => {
      markPrepared = resolve
    })
    const delivery = new Promise<void>((resolve) => {
      allowWrite = resolve
    })
    const hold = async (response: Promise<Message | undefined>) => {
      const preparedResponse = await response
      markPrepared()
      await delivery
      return preparedResponse
    }
    const handle = ep.handle.bind(ep)
    const handleForSend = ep.handleForSend.bind(ep)
    ep.handle = (frame) => hold(handle(frame))
    ep.handleForSend = (frame) => hold(handleForSend(frame))
    const w = await wire(ep)
    w.client.write(
      encodeFrame({
        jsonrpc: '2.0',
        id: 9,
        method: '_agnes/v1/session.share.open',
        params: { shareId: snapshot.shareId, token },
      }),
    )
    await prepared
    store.revoke('owned', snapshot.shareId)
    allowWrite()
    const response = await w.response(9)
    expect(response).toMatchObject({ error: { code: -32006 } })
    expect(response).not.toHaveProperty('result')
  } finally {
    store.dispose()
  }
})
it('runs initialize/new/prompt through real socket, LocalEndpoint, Host and core', async () => {
  const h = await openTestHost({ script: [say('socket answer')] })
  cleanups.push(h.close)
  const w = await wire(h.endpoint({ pollMs: 5 }))
  w.client.write(encodeFrame(init))
  expect(await w.response(1)).toMatchObject({ result: { protocolVersion: 1 } })
  w.client.write(
    encodeFrame({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: h.dataDir, mcpServers: [] } }),
  )
  const created = await w.response(2)
  const sessionId = (created.result as { sessionId: string }).sessionId
  w.client.write(
    encodeFrame({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'hi' }] },
    }),
  )
  expect(await w.response(3)).toMatchObject({ result: { stopReason: 'end_turn' } })
  expect(JSON.stringify(w.frames)).toContain('socket answer')
})
it('routes a reverse permission reply while its originating handler is still pending', async () => {
  const ep = endpoint()
  ep.register('_agnes/v1/apis.list', async () => {
    const answer = await ep.request('session/request_permission', {
      sessionId: 's',
      toolCall: { toolCallId: 't' },
      options: [],
    })
    expect(answer).toEqual({ accepted: true })
    return {
      profile: { name: 'local', resolvedProfileHash: null, presets: { default: 'p', allowed: ['p'] } },
      families: [],
    }
  })
  const w = await wire(ep)
  w.client.write(encodeFrame(init))
  await w.response(1)
  w.client.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: '_agnes/v1/apis.list', params: {} }))
  const ask = await w.next()
  expect(ask.method).toBe('session/request_permission')
  w.client.write(encodeFrame({ jsonrpc: '2.0', id: ask.id, result: { accepted: true } }))
  expect(await w.response(2)).toMatchObject({ result: { families: [] } })
  expect(ep.pendingRequests()).toBe(0)
})
it.each([
  '{\n',
  'null\n',
  '{"jsonrpc":"1.0","id":1,"method":"initialize"}\n',
  '{"jsonrpc":"2.0","id":null,"method":"initialize"}\n',
])('flushes fixed errors and closes malformed input %j', async (input) => {
  const w = await wire(endpoint())
  const ended = once(w.client, 'close')
  w.client.write(input)
  expect(await w.next()).toMatchObject({ id: null, error: { code: input === '{\n' ? -32700 : -32600 } })
  await ended
})
it('enforces the default 1000 in-flight message limit on actual socket traffic', async () => {
  const ep = endpoint()
  ep.register('_agnes/v1/apis.list', () => new Promise(() => {}))
  const w = await wire(ep)
  w.client.write(encodeFrame(init))
  await w.response(1)
  const ended = once(w.client, 'close')
  for (let n = 0; n < 1001; n++)
    w.client.write(encodeFrame({ jsonrpc: '2.0', id: n + 2, method: '_agnes/v1/apis.list', params: {} }))
  expect(await w.next()).toMatchObject({ error: { code: -32001 } })
  await ended
})

it('holds notifications behind a reader that is not reading instead of closing on it', async () => {
  // Past 1000 un-flushed writes the connection used to end with OVERLOADED, so replaying a ledger
  // longer than that to an ordinary client (agh export of a long session) failed on every retry.
  const ep = endpoint(),
    w = await wire(ep)
  w.client.pause()
  const total = 3000
  for (let n = 0; n < total; n++)
    ep.push({ jsonrpc: '2.0', method: 'test/row', params: { n, text: 'x'.repeat(256) } })
  await new Promise((resolve) => setTimeout(resolve, 50))
  // The socket refused more, so the remainder waits in the endpoint queue that feeds measure.
  expect(ep.pending().events).toBeGreaterThan(0)
  w.client.resume()
  const seen: unknown[] = []
  for (let n = 0; n < total; n++) seen.push(((await w.next()).params as { n: number }).n)
  expect(seen).toEqual(Array.from({ length: total }, (_, n) => n))
  expect(w.client.destroyed).toBe(false)
  expect(w.closeCount()).toBe(0)
})

it('fails only the request whose response is over the frame ceiling and keeps the connection', async () => {
  // A bare endpoint: what is under test is the socket binding, not any method's result schema.
  const replies: Message[] = []
  const finished: Array<{ message: Message; sent: boolean }> = []
  const checks: Message[] = []
  const ep = {
    async handle(msg: Message): Promise<Message> {
      const id = (msg as { id: number }).id
      return { jsonrpc: '2.0', id, result: { text: id === 1 ? 'x'.repeat(MAX_FRAME_BYTES) : 'ok' } }
    },
    async handleForSend(msg: Message) {
      const reply = await this.handle(msg)
      replies.push(reply)
      return reply
    },
    beforeSend(message: Message) {
      checks.push(message)
      return message
    },
    finishSend(message: Message, sent: boolean) {
      finished.push({ message, sent })
    },
    notifications: {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Message, void>>(() => {}) }),
    },
    close: async () => undefined,
  }
  const w = await wire(ep)
  w.client.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'test/large', params: {} }))
  expect(await w.response(1)).toMatchObject({
    error: { code: -32603, data: { code: 'RESPONSE_TOO_LARGE' } },
  })
  w.client.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'test/small', params: {} }))
  expect(await w.response(2)).toMatchObject({ result: { text: 'ok' } })
  expect(finished.map(({ message, sent }) => [(message as { id: number }).id, sent])).toEqual([
    [1, false],
    [2, true],
  ])
  expect(finished[0]?.message).toBe(replies[0])
  expect(finished[1]?.message).toBe(replies[1])
  expect(checks).not.toContain(replies[0])
  expect(w.closeCount()).toBe(0)
})

it('rejects an outbound frame over the configured byte ceiling on a real socket', async () => {
  const ep = endpoint(),
    w = await wire(ep)
  const ended = once(w.client, 'close')
  ep.push({ jsonrpc: '2.0', method: 'test/large', params: { text: 'x'.repeat(MAX_FRAME_BYTES) } })
  expect((await w.next()).error).toMatchObject({ code: -32603 })
  await ended
})
