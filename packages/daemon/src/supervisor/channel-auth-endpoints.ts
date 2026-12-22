import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { runQueued } from '@agnes/daemon-rpc/local/command-queue'
import { createSessionInternal } from '@agnes/daemon-rpc/local/methods/acp'
import { type AgnesContext, requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import { sessionChannelQueueKey } from '@agnes/daemon-rpc/local/methods/session-channels'
import { ActivationInProgressError } from '@agnes/host'
import { type AppServerMethods, rpcError } from '@agnes/protocol'
import type { DispatchState } from './assembly-client-dispatch.js'
import type { AssemblyBase } from './assembly-options.js'
import type { SessionsState } from './assembly-session-services.js'
import type { StoresState } from './assembly-stores.js'
import type { WorkersState } from './assembly-workers.js'
import { channelAuthSessions } from './channel-auth-sessions.js'

export function channelAuthEndpoints(
  state: Pick<
    AssemblyBase & DispatchState & SessionsState & StoresState & WorkersState,
    'o' | 'jobTables' | 'commandQueue' | 'pool' | 'workspaceCatalog' | 'sessionOwnership' | 'preferences'
  >,
) {
  const { o, pool } = state
  const authSessions = channelAuthSessions({
    profile: o.profile.name,
    ...(state.jobTables ? { table: state.jobTables.table('channel_auth_sessions') } : {}),
    queue: state.commandQueue,
    worker: () => pool.acquireSharedWorker(),
    workspace: async () => {
      const current = state.workspaceCatalog.managedChats.current
      if (!current) throw rpcError('SEMANTIC_REJECTED', { code: 'E_WORKSPACE_REQUIRED' })
      try {
        return (await state.workspaceCatalog.bind(undefined, current)).path
      } catch {
        throw rpcError('SEMANTIC_REJECTED', { code: 'E_WORKSPACE_REQUIRED' })
      }
    },
    owns: (key, call) => {
      const owner = state.sessionOwnership.resolve(key)
      return owner?.active === true && owner.principalId === call.conn.principalId
    },
    archived: (key) => state.preferences.get(key).archived,
  })
  return (ep: LocalEndpoint, cx: AgnesContext) => {
    const requireOwner = requireSessionOwner(cx)
    for (const op of ['start', 'poll', 'submitCode', 'cancel'] as const) {
      ep.register(`_agnes/v1/channels.auth.${op}`, async (params, call) => {
        if (call.conn.authKind !== 'local' || call.conn.credentialKind !== 'local')
          throw rpcError('CAPABILITY_DENIED')
        const request = params as AppServerMethods[`_agnes/v1/channels.auth.${typeof op}`]['params']
        const send = async (workspace?: string) => {
          const link = await pool.acquireSharedWorker()
          return link.command(`channels.auth.${op}`, {
            ...request,
            ...(workspace === undefined ? {} : { workspace }),
          })
        }
        if (!request.bind) return send()
        const bind = request.bind
        const sessionId = 'sessionId' in bind ? bind.sessionId : undefined
        if (sessionId !== undefined) {
          requireOwner(`channels.auth.${op}`, sessionId, call)
          if (op === 'cancel') return send()
        }
        let invocation: ReturnType<typeof cx.activationBarrier.admit>
        try {
          invocation = cx.activationBarrier.admit('service')
        } catch (error) {
          if (error instanceof ActivationInProgressError)
            throw rpcError('OVERLOADED', {
              reason: error.reason,
              operationId: error.operationId,
              retryAfterMs: 500,
            })
          throw error
        }
        if ('kind' in bind)
          return invocation.run(() =>
            authSessions(
              op,
              { ...request, bind },
              {
                ...call,
                async openChannelSession(key, cwd) {
                  await createSessionInternal(
                    cx,
                    {
                      cwd,
                      mcpServers: [],
                      _meta: { 'ai.agnes.harness': { sessionKey: key } },
                    },
                    call,
                  )
                },
              },
            ),
          )
        return invocation.run(() =>
          runQueued(cx.commandQueue, sessionChannelQueueKey(bind.sessionId), call.signal, async () => {
            requireOwner(`channels.auth.${op}`, bind.sessionId, call)
            if (state.preferences.get(bind.sessionId).archived)
              throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_ARCHIVED' })
            let workspace: string
            try {
              workspace = (await cx.workspaces.restoreBinding(bind.sessionId)).canonicalRoot
            } catch {
              throw rpcError('INTERNAL_ERROR', { code: 'E_WORKSPACE_REQUIRED', sessionId: bind.sessionId })
            }
            return send(workspace)
          }),
        )
      })
    }
  }
}
