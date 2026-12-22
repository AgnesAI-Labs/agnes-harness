import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { CommandJournal, JournalIdentity } from '@agnes/daemon-foundation/local/ports'
import { ActivationInProgressError, type ExtensionActivationBarrier } from '@agnes/host'
import { type AppServerMethods, type JsonValue, rpcError } from '@agnes/protocol'
import { commandBinding } from '../command-binding.js'
import type { CommandQueue } from '../command-queue.js'
import { runQueued } from '../command-queue.js'

export type SessionChannelAction = 'list' | 'bind' | 'update' | 'unbind'

export const sessionChannelQueueKey = (sessionId: string): string => `session-channels:${sessionId}`

export type SessionChannelsContext = {
  activationBarrier: ExtensionActivationBarrier
  journal: CommandJournal
  commandQueue: CommandQueue
  requireOwner(method: string, sessionId: string, call: CallContext): void
  isArchived?(sessionId: string): boolean
  resolveWorkspace(sessionId: string, action?: SessionChannelAction): Promise<string>
  list(
    params: AppServerMethods['_agnes/v1/session.channels.list']['params'],
    credential: unknown,
    workspace: string,
  ): Promise<AppServerMethods['_agnes/v1/session.channels.list']['result']>
  bind(
    params: AppServerMethods['_agnes/v1/session.channels.bind']['params'],
    credential: unknown,
    workspace: string,
  ): Promise<JsonValue>
  update(
    params: AppServerMethods['_agnes/v1/session.channels.update']['params'],
    credential: unknown,
    workspace: string,
  ): Promise<JsonValue>
  unbind(
    params: AppServerMethods['_agnes/v1/session.channels.unbind']['params'],
    credential: unknown,
    workspace: string,
  ): Promise<JsonValue>
}

const KNOWN_REFUSAL_CODES = new Set([
  'CAPABILITY_DENIED',
  'INVALID_PARAMS',
  'SEMANTIC_REJECTED',
  'SESSION_NOT_FOUND',
  'ID_CONFLICT',
  'E_WORKSPACE_REQUIRED',
])

function resolveCredential(call: CallContext): unknown {
  if (call.conn.authKind === 'local' && call.conn.credentialKind === 'local') return { kind: 'local' }
  if (call.conn.credential !== undefined) return call.conn.credential
  throw rpcError('CAPABILITY_DENIED')
}

function isKnownRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const data = (error as { data?: { code?: unknown } }).data
  const code = typeof data?.code === 'string' ? data.code : undefined
  return code !== undefined && KNOWN_REFUSAL_CODES.has(code)
}

function admitService(barrier: ExtensionActivationBarrier) {
  try {
    return barrier.admit('service')
  } catch (error) {
    if (error instanceof ActivationInProgressError)
      throw rpcError('OVERLOADED', {
        reason: error.reason,
        operationId: error.operationId,
        retryAfterMs: 500,
      })
    throw error
  }
}

export function registerSessionChannels(ep: LocalEndpoint, cx: SessionChannelsContext): void {
  ep.register('_agnes/v1/session.channels.list', async (params, call) => {
    const p = params as AppServerMethods['_agnes/v1/session.channels.list']['params']
    const invocation = admitService(cx.activationBarrier)
    return invocation.run(async () => {
      const credential = resolveCredential(call)
      cx.requireOwner('session.channels.list', p.sessionId, call)
      const workspace = await cx.resolveWorkspace(p.sessionId, 'list')
      return cx.list(p, credential, workspace)
    })
  })

  const registerMutation = <
    Action extends 'bind' | 'update' | 'unbind',
    Params extends { sessionId: string; commandId: string },
  >(
    action: Action,
    run: (params: Params, credential: unknown, workspace: string) => Promise<JsonValue>,
  ) => {
    ep.register(`_agnes/v1/session.channels.${action}`, async (params, call) => {
      const p = params as Params
      const invocation = admitService(cx.activationBarrier)
      return invocation.run(async () => {
        const credential = resolveCredential(call)
        cx.requireOwner(`session.channels.${action}`, p.sessionId, call)
        const workspace = await cx.resolveWorkspace(p.sessionId, action)
        const queueKey = sessionChannelQueueKey(p.sessionId)
        const identity: JournalIdentity = {
          principalId: call.conn.principalId,
          clientId: call.conn.authKind === 'local' ? (call.conn.clientId ?? 'local') : call.conn.principalId,
          sessionId: `${queueKey}:${action}`,
          commandId: p.commandId,
        }
        const binding = commandBinding(`session.channels.${action}`, p.sessionId, undefined, p)
        const state = await cx.journal.begin(identity, binding)
        if (state.state === 'complete') return (state.result as { result: JsonValue }).result
        if (state.state === 'uncertain') throw rpcError('OUTCOME_UNKNOWN')
        if (state.state === 'conflict') throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
        if (state.state === 'corrupt') throw rpcError('INTERNAL_ERROR')

        let dispatched = false
        let result: JsonValue
        try {
          result = await runQueued(cx.commandQueue, queueKey, call.signal, () => {
            if (action !== 'unbind' && cx.isArchived?.(p.sessionId))
              throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_ARCHIVED' })
            dispatched = true
            return run(p, credential, workspace)
          })
        } catch (error) {
          if (!dispatched || isKnownRefusal(error)) {
            await cx.journal.abandon(identity)
            if (!dispatched && call.signal.aborted) throw rpcError('REQUEST_TIMEOUT')
            throw error
          }
          throw rpcError('OUTCOME_UNKNOWN')
        }
        try {
          await cx.journal.complete(identity, { result })
        } catch {
          throw rpcError('OUTCOME_UNKNOWN')
        }
        return result
      })
    })
  }

  registerMutation(
    'bind',
    (p: AppServerMethods['_agnes/v1/session.channels.bind']['params'], credential, workspace) =>
      cx.bind(p, credential, workspace),
  )
  registerMutation(
    'update',
    (p: AppServerMethods['_agnes/v1/session.channels.update']['params'], credential, workspace) =>
      cx.update(p, credential, workspace),
  )
  registerMutation(
    'unbind',
    (p: AppServerMethods['_agnes/v1/session.channels.unbind']['params'], credential, workspace) =>
      cx.unbind(p, credential, workspace),
  )
}
