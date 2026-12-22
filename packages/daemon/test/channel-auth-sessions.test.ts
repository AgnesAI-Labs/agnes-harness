import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'
import { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { rpcError } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { sqliteTables } from '../../daemon-foundation/test/sqlite-tables.js'
import { channelAuthSessions } from '../src/supervisor/channel-auth-sessions.js'

const bind = { kind: 'new-session', operationId: 'scan-1' } as const
const start = { bind, extension: 'ext:fake/wechat/main', mode: 'qr' }
const target = { instanceId: 'qr-robot', targetId: 'private-chat' }

function fixture(tables: ReturnType<typeof sqliteTables>) {
  const sessions = new Map<string, { principalId: string; workspace: string }>()
  const pending = new Map<string, string>()
  const routes = new Map<string, typeof target>()
  const transport: {
    approved: boolean
    lostReply: boolean
    expiresAfterPreparation: boolean
    beforePrepared?: () => Promise<void>
  } = { approved: false, lostReply: false, expiresAfterPreparation: false }
  const scoped = (principalId = 'local') =>
    ({
      conn: { principalId },
      clock: Date.now,
      signal: new AbortController().signal,
      async openChannelSession(sessionId, workspace) {
        sessions.set(sessionId, { principalId, workspace })
      },
    }) satisfies Pick<
      Parameters<ReturnType<typeof channelAuthSessions>>[2],
      'clock' | 'signal' | 'openChannelSession'
    > & {
      conn: Pick<CallContext['conn'], 'principalId'>
    }
  const reopen = () =>
    channelAuthSessions({
      profile: 'local-dev',
      queue: new CommandQueue(),
      table: tables.table('channel_auth_sessions'),
      workspace: async () => '/managed-chats',
      owns: (sessionId, call) => sessions.get(sessionId)?.principalId === call.conn.principalId,
      archived: () => false,
      worker: async () => ({
        async command(method, params) {
          const attemptId = (params.attemptId ?? params.newSessionAttemptId) as string
          const sessionId = (params.sessionId ??
            (params.bind as { sessionId?: string } | undefined)?.sessionId) as string
          if (method === 'channels.auth.checkNew') {
            const active = routes.get(sessionId)
            return active?.instanceId === params.instanceId && active?.targetId === params.targetId
          }
          if (method === 'channels.auth.start') {
            pending.set(attemptId, sessionId)
            return { attemptId, state: 'scanned' }
          }
          if (pending.get(attemptId) !== sessionId)
            throw rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
          if (method === 'channels.auth.cancel') {
            pending.delete(attemptId)
            return { cancelled: true }
          }
          if (method === 'channels.auth.poll') {
            if (!transport.approved) return { attemptId, state: 'scanned' }
            await transport.beforePrepared?.()
            if (transport.expiresAfterPreparation) pending.delete(attemptId)
            return { attemptId, state: 'prepared', ...target }
          }
          expect(method).toBe('channels.auth.commitNew')
          expect(sessions.has(sessionId)).toBe(true)
          routes.set(sessionId, target)
          if (transport.lostReply) throw rpcError('OUTCOME_UNKNOWN')
          return { attemptId, state: 'bound', instanceId: target.instanceId, sessionId }
        },
      }),
    })
  return {
    reopen,
    sessions,
    routes,
    pending,
    transport,
    call: (principalId?: string) =>
      scoped(principalId) as Parameters<ReturnType<typeof channelAuthSessions>>[2],
  }
}

async function startAttempt(
  auth: ReturnType<typeof channelAuthSessions>,
  call: ReturnType<ReturnType<typeof fixture>['call']>,
) {
  const result = await auth('start', start, call)
  expect(result).toMatchObject({ state: 'scanned' })
  if (!('attemptId' in result)) throw new Error('expected auth attempt')
  return result.attemptId
}

it('opens exactly one owned session when the prepared route activates and recovers a lost result', async () => {
  const db = sqliteTables()
  try {
    const { reopen, sessions, routes, pending, transport, call } = fixture(db)
    const auth = reopen()
    const attemptId = await startAttempt(auth, call())
    await expect(auth('start', start, call())).resolves.toMatchObject({ attemptId, state: 'scanned' })
    expect(sessions.size).toBe(0)
    await expect(auth('poll', { bind, attemptId }, call('other'))).rejects.toMatchObject({
      data: { reason: 'CHANNEL_AUTH_NOT_FOUND' },
    })

    transport.approved = true
    transport.lostReply = true
    await expect(auth('poll', { bind, attemptId }, call())).rejects.toMatchObject({
      data: { code: 'OUTCOME_UNKNOWN' },
    })
    expect(sessions.size).toBe(1)
    expect(routes.size).toBe(1)
    const [sessionId] = sessions.keys()
    if (!sessionId) throw new Error('missing dedicated session')
    expect(sessions.get(sessionId)).toEqual({ principalId: 'local', workspace: '/managed-chats' })
    await expect(auth('cancel', { bind, attemptId }, call())).resolves.toEqual({ cancelled: false })

    pending.clear()
    const restarted = reopen()
    const expected = { attemptId, state: 'bound', instanceId: target.instanceId, sessionId, created: true }
    await expect(restarted('poll', { bind, attemptId }, call())).resolves.toEqual(expected)
    await expect(restarted('start', start, call())).resolves.toEqual(expected)
    expect(sessions.size).toBe(1)
  } finally {
    await db.close()
  }
})

it('leaves no session after cancellation or when a prepared grant expires before admission', async () => {
  const db = sqliteTables()
  try {
    const { reopen, sessions, routes, transport, call } = fixture(db)
    const auth = reopen()
    const attemptId = await startAttempt(auth, call())
    transport.approved = true
    transport.expiresAfterPreparation = true
    await expect(auth('poll', { bind, attemptId }, call())).resolves.toEqual({ attemptId, state: 'expired' })
    expect(sessions.size).toBe(0)

    transport.approved = false
    const refreshed = await startAttempt(auth, call())
    expect(refreshed).not.toBe(attemptId)
    await expect(auth('cancel', { bind, attemptId: refreshed }, call())).resolves.toEqual({ cancelled: true })
    const restarted = reopen()
    await expect(restarted('poll', { bind, attemptId: refreshed }, call())).resolves.toEqual({
      attemptId: refreshed,
      state: 'expired',
    })
    expect(await startAttempt(restarted, call())).not.toBe(refreshed)
    expect(sessions.size).toBe(0)
    expect(routes.size).toBe(0)
  } finally {
    await db.close()
  }
})

it('cancels an in-flight authorization before admitting the session', async () => {
  const db = sqliteTables()
  let release = () => {}
  try {
    const { reopen, sessions, routes, transport, call } = fixture(db)
    const auth = reopen()
    const attemptId = await startAttempt(auth, call())
    const blocked = new Promise<void>((done) => {
      release = done
    })
    const entered = new Promise<void>((done) => {
      transport.beforePrepared = () => {
        done()
        return blocked
      }
    })
    transport.approved = true
    const poll = auth('poll', { bind, attemptId }, call())
    await entered
    await expect(auth('cancel', { bind, attemptId }, call())).resolves.toEqual({ cancelled: true })
    release()
    await expect(poll).resolves.toEqual({ attemptId, state: 'expired' })
    expect(sessions.size).toBe(0)
    expect(routes.size).toBe(0)
  } finally {
    release()
    await db.close()
  }
})
