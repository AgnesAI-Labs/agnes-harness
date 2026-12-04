import { randomBytes } from 'node:crypto'
import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'
import type { TableHandle } from '@agnes/daemon-foundation/storage/table'
import { type CommandQueue, runQueued } from '@agnes/daemon-rpc/local/command-queue'
import { sessionChannelQueueKey } from '@agnes/daemon-rpc/local/methods/session-channels'
import { type ChannelAuthStepResult, rpcError } from '@agnes/protocol'
import type { WorkerLink } from './worker-link.js'

type AuthAction = 'start' | 'poll' | 'submitCode' | 'cancel'
type AuthRequest = {
  bind: { kind: 'new-session'; operationId: string }
  extension?: string
  attemptId?: string
  mode?: string
  config?: unknown
  code?: string
}
type Target = { instanceId: string; targetId: string }
type Attempt = {
  extension: string
  workspace: string
  attemptId: string
  sessionId: string
  phase: 'authorizing' | 'prepared' | 'committing' | 'bound' | 'cancelled'
  target?: Target
}
type PreparedStep = Target & { attemptId: string; state: 'prepared' }
type WorkerStep = ChannelAuthStepResult | PreparedStep
type AuthReply = ChannelAuthStepResult | { cancelled: boolean }
type AuthCall = CallContext & { openChannelSession(sessionId: string, workspace: string): Promise<void> }

const newAttemptId = () => randomBytes(16).toString('hex')
const notFound = () => rpcError('SEMANTIC_REJECTED', { reason: 'CHANNEL_AUTH_NOT_FOUND' })
const attemptMissing = (error: unknown) =>
  (error as { data?: { reason?: unknown } } | undefined)?.data?.reason === 'CHANNEL_AUTH_NOT_FOUND'
const expired = (attempt: Attempt): ChannelAuthStepResult => ({
  attemptId: attempt.attemptId,
  state: 'expired',
})

function openChannelAuthAttempts(table: TableHandle | undefined) {
  const memory = new Map<string, Attempt>()
  table?.exec(
    'CREATE TABLE IF NOT EXISTS channel_auth_sessions (scope TEXT PRIMARY KEY, record TEXT NOT NULL)',
  )
  const read = (scope: string): Attempt | undefined => {
    if (!table) return memory.get(scope)
    const row = table.get<{ record: string }>('SELECT record FROM channel_auth_sessions WHERE scope = ?', [
      scope,
    ])
    return row && (JSON.parse(row.record) as Attempt)
  }
  const write = (scope: string, attempt: Attempt) => {
    if (table) {
      table.exec(
        'INSERT INTO channel_auth_sessions (scope, record) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET record = excluded.record',
        [scope, JSON.stringify(attempt)],
      )
    } else {
      memory.set(scope, attempt)
    }
  }
  return { read, write }
}

/** Stores the admission key before creating the session, without saving a QR code or credentials. */
export function channelAuthSessions(deps: {
  profile: string
  table?: TableHandle
  queue: CommandQueue
  worker(): Promise<Pick<WorkerLink, 'command'>>
  workspace(): Promise<string>
  owns(sessionId: string, call: CallContext): boolean
  archived(sessionId: string): boolean
}) {
  const { read, write } = openChannelAuthAttempts(deps.table)
  const isCurrent = (scope: string, attempt: Attempt) => {
    const current = read(scope)
    return current?.attemptId === attempt.attemptId && current.phase !== 'cancelled'
  }

  function bound(scope: string, attempt: Attempt, target: Target): ChannelAuthStepResult {
    write(scope, { ...attempt, target, phase: 'bound' })
    return {
      attemptId: attempt.attemptId,
      state: 'bound',
      instanceId: target.instanceId,
      sessionId: attempt.sessionId,
      created: true,
    }
  }

  async function recover(
    scope: string,
    attempt: Attempt,
    call: CallContext,
  ): Promise<ChannelAuthStepResult | undefined> {
    if (!attempt.target || !deps.owns(attempt.sessionId, call) || deps.archived(attempt.sessionId)) return
    const worker = await deps.worker()
    if (
      (await worker.command('channels.auth.checkNew', {
        workspace: attempt.workspace,
        extension: attempt.extension,
        sessionId: attempt.sessionId,
        ...attempt.target,
      })) === true &&
      isCurrent(scope, attempt)
    )
      return bound(scope, attempt, attempt.target)
  }

  async function commit(scope: string, attempt: Attempt, call: AuthCall): Promise<ChannelAuthStepResult> {
    const target = attempt.target
    if (!target || (await deps.workspace()) !== attempt.workspace) throw rpcError('CAPABILITY_DENIED')
    return runQueued(deps.queue, sessionChannelQueueKey(attempt.sessionId), call.signal, async () => {
      if (deps.archived(attempt.sessionId)) throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_ARCHIVED' })
      try {
        // A replay can already have an open session and an active route after the reply was lost.
        const recovered = await recover(scope, attempt, call)
        if (recovered) return recovered
        const worker = await deps.worker()
        const prepared = (await worker.command('channels.auth.poll', {
          attemptId: attempt.attemptId,
          bind: { sessionId: attempt.sessionId },
          workspace: attempt.workspace,
        })) as WorkerStep
        if (prepared.attemptId !== attempt.attemptId) throw rpcError('OUTCOME_UNKNOWN')
        if (prepared.state === 'expired' || prepared.state === 'failed') return prepared
        if (
          prepared.state !== 'prepared' ||
          prepared.instanceId !== target.instanceId ||
          prepared.targetId !== target.targetId
        )
          throw rpcError('OUTCOME_UNKNOWN')
        if (!isCurrent(scope, attempt)) return expired(attempt)
        call.signal.throwIfAborted()
        // Cancellation and admission compete on this phase before any session is opened.
        write(scope, { ...attempt, phase: 'committing' })
        await call.openChannelSession(attempt.sessionId, attempt.workspace)
        if (!deps.owns(attempt.sessionId, call)) throw rpcError('CAPABILITY_DENIED')
        const reply = (await worker.command('channels.auth.commitNew', {
          attemptId: attempt.attemptId,
          sessionId: attempt.sessionId,
          workspace: attempt.workspace,
        })) as ChannelAuthStepResult
        if (reply.attemptId !== attempt.attemptId) throw rpcError('OUTCOME_UNKNOWN')
        if (reply.state === 'bound') {
          if (reply.sessionId !== attempt.sessionId || reply.instanceId !== target.instanceId)
            throw rpcError('OUTCOME_UNKNOWN')
          return bound(scope, attempt, target)
        }
        if (reply.state === 'expired' || reply.state === 'failed') return reply
        throw rpcError('OUTCOME_UNKNOWN')
      } catch (error) {
        if (attemptMissing(error)) {
          return (await recover(scope, attempt, call)) ?? expired(attempt)
        }
        throw error
      }
    })
  }

  async function continueAuth(
    scope: string,
    attempt: Attempt,
    action: Exclude<AuthAction, 'cancel'>,
    request: AuthRequest,
    call: AuthCall,
  ): Promise<ChannelAuthStepResult> {
    const worker = await deps.worker()
    const bind = { sessionId: attempt.sessionId }
    const params =
      action === 'start'
        ? { extension: attempt.extension, mode: 'qr', bind, newSessionAttemptId: attempt.attemptId }
        : { attemptId: attempt.attemptId, bind, ...(action === 'submitCode' ? { code: request.code } : {}) }
    const method = `channels.auth.${action}` as const
    const reply = (await worker.command(method, { ...params, workspace: attempt.workspace })) as WorkerStep
    if (reply.attemptId !== attempt.attemptId) throw rpcError('OUTCOME_UNKNOWN')
    if (!isCurrent(scope, attempt)) return expired(attempt)
    if (reply.state !== 'prepared') {
      // Prepared target information and standalone authentication references are private to the worker.
      if (reply.state === 'bound' || reply.state === 'completed') throw rpcError('OUTCOME_UNKNOWN')
      return reply
    }
    call.signal.throwIfAborted()
    if (
      attempt.target &&
      (attempt.target.instanceId !== reply.instanceId || attempt.target.targetId !== reply.targetId)
    ) {
      await worker.command('channels.auth.cancel', { attemptId: attempt.attemptId, bind })
      return { attemptId: attempt.attemptId, state: 'failed', code: 'binding-conflict' }
    }
    const prepared: Attempt = {
      ...attempt,
      target: { instanceId: reply.instanceId, targetId: reply.targetId },
      phase: 'prepared',
    }
    write(scope, prepared)
    return commit(scope, prepared, call)
  }

  async function cancel(scope: string, request: AuthRequest): Promise<{ cancelled: boolean }> {
    const attempt = read(scope)
    if (!attempt || attempt.attemptId !== request.attemptId) throw notFound()
    if (attempt.phase === 'bound' || attempt.phase === 'committing') return { cancelled: false }
    if (attempt.phase === 'cancelled') return { cancelled: true }
    write(scope, { ...attempt, phase: 'cancelled' })
    try {
      const worker = await deps.worker()
      await worker.command('channels.auth.cancel', {
        attemptId: attempt.attemptId,
        bind: { sessionId: attempt.sessionId },
      })
    } catch (error) {
      if (!attemptMissing(error)) throw error
    }
    return { cancelled: true }
  }

  return (action: AuthAction, request: AuthRequest, call: AuthCall): Promise<AuthReply> => {
    if (action === 'start' && (request.mode !== 'qr' || request.config !== undefined || !request.extension))
      throw rpcError('INVALID_PARAMS')
    const scope = JSON.stringify([deps.profile, call.conn.principalId, request.bind.operationId])
    if (action === 'cancel') return cancel(scope, request)
    return runQueued(deps.queue, `channel-auth-session:${scope}`, call.signal, async () => {
      const attempt = read(scope)
      if (action === 'start' && attempt && attempt.extension !== request.extension)
        throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
      if (action !== 'start' && (!attempt || attempt.attemptId !== request.attemptId)) throw notFound()

      if (attempt?.phase === 'cancelled' && action !== 'start') return expired(attempt)
      if (attempt?.phase === 'bound')
        return (
          (await recover(scope, attempt, call)) ?? {
            attemptId: attempt.attemptId,
            state: 'failed',
            code: 'binding-unavailable',
          }
        )

      const workspace = await deps.workspace()
      if (attempt && attempt.workspace !== workspace) throw rpcError('CAPABILITY_DENIED')
      if (attempt && attempt.phase !== 'cancelled') {
        let reply: ChannelAuthStepResult
        try {
          reply =
            attempt.phase === 'prepared' || attempt.phase === 'committing'
              ? await commit(scope, attempt, call)
              : await continueAuth(scope, attempt, action === 'start' ? 'poll' : action, request, call)
        } catch (error) {
          if (!attemptMissing(error)) throw error
          reply = expired(attempt)
        }
        if (!isCurrent(scope, attempt)) return expired(attempt)
        if (action !== 'start' || (reply.state !== 'expired' && reply.state !== 'failed')) return reply
      }

      if (action !== 'start' || !request.extension) throw notFound()
      const started: Attempt = {
        attemptId: newAttemptId(),
        sessionId: attempt?.sessionId ?? `channel:${newAttemptId()}`,
        extension: request.extension,
        workspace,
        phase: 'authorizing',
        ...(attempt?.target ? { target: attempt.target } : {}),
      }
      write(scope, started)
      return continueAuth(scope, started, 'start', request, call)
    })
  }
}
