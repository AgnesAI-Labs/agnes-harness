import type { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { LocalContext } from '@agnes/daemon-rpc/local/methods/acp'
import { type AgnesContext, requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import { registerSessionChannels } from '@agnes/daemon-rpc/local/methods/session-channels'
import {
  registerSessionWorkspaceReveal,
  registerWorkspaceReveal,
} from '@agnes/daemon-rpc/local/methods/session-workspace-reveal'
import { type AppServerMethods, type JsonValue, rpcError } from '@agnes/protocol'
import { registerWorkerSessionReads, type SessionViewRead } from './session-reads.js'
import type { WorkerPool } from './worker-pool.js'

/** Best-effort detach of active channel bindings when a session is archived. */
export async function detachArchivedSessionChannels(
  pool: Pick<WorkerPool, 'businessWorker'>,
  sessionId: string,
  workspace?: string,
  audit?: (event: { kind: string; sessionKey: string; level: string; message: string }) => void,
): Promise<void> {
  try {
    const worker = pool.businessWorker()
    if (!worker?.link.alive) return
    await worker.link.command(
      'channels.detachSession',
      { sessionId, ...(workspace ? { workspace } : {}) },
      { timeoutMs: 10_000 },
    )
  } catch (error) {
    audit?.({
      kind: 'worker.log',
      sessionKey: sessionId,
      level: 'warn',
      message: `failed to detach channel bindings on archive: ${error instanceof Error ? error.message : String(error)}`,
    })
  }
}

/** Bind session utilities to the same owner and server-established transport policy. */
export function registerSessionMethods(
  endpoint: LocalEndpoint,
  pool: Pick<WorkerPool, 'acquireSharedWorker'>,
  context: Pick<
    AgnesContext,
    'registry' | 'sessionOwnership' | 'workspaces' | 'activationBarrier' | 'journal' | 'commandQueue'
  > &
    Pick<LocalContext, 'auth'>,
  viewRead?: SessionViewRead,
): void {
  const owner = requireSessionOwner(context)
  registerWorkspaceReveal(endpoint, context.workspaces, {
    local: context.auth.config.transport === 'unix' || context.auth.config.localWeb === true,
  })
  registerWorkerSessionReads(endpoint, pool, owner, viewRead)
  registerSessionWorkspaceReveal(endpoint, context.workspaces, owner, {
    local: context.auth.config.transport === 'unix' || context.auth.config.localWeb === true,
  })
  registerSessionChannels(endpoint, {
    activationBarrier: context.activationBarrier,
    journal: context.journal,
    commandQueue: context.commandQueue,
    requireOwner: owner,
    resolveWorkspace: async (sessionId) => {
      try {
        return (await context.workspaces.restoreBinding(sessionId)).canonicalRoot
      } catch {
        throw rpcError('INTERNAL_ERROR', { code: 'E_WORKSPACE_REQUIRED', sessionId })
      }
    },
    list: async (params, credential, workspace) => {
      const link = await pool.acquireSharedWorker()
      return (await link.command('channels.session.list', {
        params,
        credential,
        workspace,
      })) as AppServerMethods['_agnes/v1/session.channels.list']['result']
    },
    bind: async (params, credential, workspace) => {
      const link = await pool.acquireSharedWorker()
      return (await link.command('channels.session.bind', { params, credential, workspace })) as JsonValue
    },
    update: async (params, credential, workspace) => {
      const link = await pool.acquireSharedWorker()
      return (await link.command('channels.session.update', { params, credential, workspace })) as JsonValue
    },
    unbind: async (params, credential, workspace) => {
      const link = await pool.acquireSharedWorker()
      return (await link.command('channels.session.unbind', { params, credential, workspace })) as JsonValue
    },
  })
}
