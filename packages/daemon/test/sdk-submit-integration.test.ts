import { join } from 'node:path'
import { createClient, fileJournal, RequestTimeout } from '@agnes/sdk'
import { expect, it, vi } from 'vitest'
import { openTestHost } from '../../daemon-rpc/test/host.js'
import { bindConnection } from '../src/supervisor/connection.js'
import { listenUnix } from '../src/supervisor/socket.js'
import { localSdkTransport, localSocketPath } from './local-socket-path.js'

// Only the deliberately unanswered submit uses a short deadline. Initialize, session/new and
// replay are real work and retain the SDK's normal deadlines under concurrent CI load.
function expireLostAck(client: ReturnType<typeof createClient>) {
  const call = client.call.bind(client)
  let firstSubmit = true
  return vi.spyOn(client, 'call').mockImplementation(<T>(method: string, params: unknown, options = {}) => {
    if (method === '_agnes/v1/submit' && firstSubmit) {
      firstSubmit = false
      return call<T>(method, params, { ...options, timeoutMs: 200 })
    }
    return call<T>(method, params, options)
  })
}

it.each(['steer', 'followUp'] as const)(
  'recovers %s from a lost real Ack without enqueueing twice',
  async (kind) => {
    const h = await openTestHost()
    const created = vi.spyOn(h.host, 'createSession')
    const closed: Promise<void>[] = []
    const replies: unknown[] = []
    let drop = true
    const socketPath = localSocketPath(join(h.dataDir, 'daemon', 'submit.sock'))
    const server = await listenUnix(socketPath, (socket) => {
      const endpoint = h.endpoint()
      closed.push(
        bindConnection(
          socket,
          {
            notifications: endpoint.notifications,
            close: () => endpoint.close(),
            async handle(message) {
              const reply = await endpoint.handle(message)
              if ('method' in message && message.method === '_agnes/v1/submit') {
                replies.push(reply)
                if (drop) {
                  drop = false
                  return undefined
                }
              }
              return reply
            },
          },
          { onClose() {} },
        ).closed,
      )
    })
    const dir = join(h.dataDir, 'client-journal')
    const journal = fileJournal(dir, 'actual-client')
    const client = createClient({
      transport: localSdkTransport(socketPath),
      journal,
    })
    const expiringAck = expireLostAck(client)
    try {
      const session = await client.session.new({ cwd: h.dataDir })
      const core = await created.mock.results[0]?.value
      if (!core) throw new Error('missing actual core session')
      const before = core.lastSeq
      await expect(session[kind]('queued once', { commandId: 'stable' })).rejects.toBeInstanceOf(
        RequestTimeout,
      )
      const receiptSeq = before + 1
      if (kind === 'followUp')
        await vi.waitFor(async () => expect(await core.scan({ type: 'turn/end', limit: 10 })).toHaveLength(1))
      const after = core.lastSeq
      const inbox = await core.scan({ type: 'inbox', limit: 10 })
      expect(
        inbox.filter((row: { data: unknown }) => JSON.stringify(row.data).includes('"stable"')),
      ).toHaveLength(1)
      const reopened = fileJournal(dir)
      const pending = await reopened.pending(session.id)
      expect(pending).toHaveLength(1)
      expect(pending[0]?.params).toMatchObject({ clientId: 'actual-client', commandId: 'stable', kind })
      await client.resendPending(session.id)
      expect(core.lastSeq).toBe(after)
      expect(await reopened.pending(session.id)).toEqual([])
      expect(replies[0]).toMatchObject({ result: { seq: receiptSeq, replayed: false } })
      expect(replies[1]).toMatchObject({ result: { seq: receiptSeq, replayed: true } })
      expect(await session[kind]('queued once', { commandId: 'stable' })).toBe(receiptSeq)
      expect(core.lastSeq).toBe(after)
      expect(JSON.stringify(await core.scan({ toSeq: core.lastSeq }))).toContain('queued once')
      if (kind === 'followUp') {
        // The follow-up itself, after the session's context message.
        const messages = await core.scan({ type: 'user/message', limit: 10 })
        expect(
          messages.filter((row: { data: unknown }) => (row.data as { kind?: string }).kind !== 'context'),
        ).toHaveLength(1)
      }
    } finally {
      await client.close()
      await server.close()
      await Promise.all(closed)
      await h.close()
      created.mockRestore()
      expiringAck.mockRestore()
    }
  },
)

it('recovers a compact request from a lost real Ack without running the compaction turn twice', async () => {
  const h = await openTestHost()
  const created = vi.spyOn(h.host, 'createSession')
  const closed: Promise<void>[] = []
  const replies: unknown[] = []
  let drop = true
  const socketPath = localSocketPath(join(h.dataDir, 'daemon', 'compact-submit.sock'))
  const server = await listenUnix(socketPath, (socket) => {
    const endpoint = h.endpoint()
    closed.push(
      bindConnection(
        socket,
        {
          notifications: endpoint.notifications,
          close: () => endpoint.close(),
          async handle(message) {
            const reply = await endpoint.handle(message)
            if ('method' in message && message.method === '_agnes/v1/submit' && drop) {
              replies.push(reply)
              drop = false
              return undefined
            }
            if ('method' in message && message.method === '_agnes/v1/submit') replies.push(reply)
            return reply
          },
        },
        { onClose() {} },
      ).closed,
    )
  })
  const dir = join(h.dataDir, 'compact-client-journal')
  const journal = fileJournal(dir, 'actual-client')
  const client = createClient({
    transport: localSdkTransport(socketPath),
    journal,
  })
  const expiringAck = expireLostAck(client)
  try {
    const session = await client.session.new({ cwd: h.dataDir })
    const core = await created.mock.results[0]?.value
    if (!core) throw new Error('missing actual core session')
    await expect(
      session.compact('keep the current decision', { commandId: 'stable-compact' }),
    ).rejects.toBeInstanceOf(RequestTimeout)
    const after = core.lastSeq
    expect(await core.scan({ type: 'x/core/manual-compaction', order: 'asc', limit: 10 })).toHaveLength(1)
    expect(await core.scan({ type: 'turn/end', order: 'asc', limit: 10 })).toHaveLength(1)
    await client.resendPending(session.id)
    expect(core.lastSeq).toBe(after)
    expect(await core.scan({ type: 'x/core/manual-compaction', order: 'asc', limit: 10 })).toHaveLength(1)
    expect(await journal.pending(session.id)).toEqual([])
    expect(await session.compact('keep the current decision', { commandId: 'stable-compact' })).toBe(after)
    const detailed = await session.compactDetailed('keep the current decision', {
      commandId: 'stable-compact',
    })
    expect(detailed.state).not.toBe('completed')
    expect(replies[0]).toMatchObject({ result: { compact: detailed, replayed: false } })
    expect(replies.at(-1)).toMatchObject({ result: { compact: detailed, replayed: true } })
    expect(core.lastSeq).toBe(after)
  } finally {
    await client.close()
    await server.close()
    await Promise.all(closed)
    await h.close()
    created.mockRestore()
    expiringAck.mockRestore()
  }
})
