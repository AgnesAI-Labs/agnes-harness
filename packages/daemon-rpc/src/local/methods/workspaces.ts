import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import {
  SessionWorkspaceConflictError,
  type WorkspaceCatalog,
} from '@agnes/daemon-foundation/storage/workspaces'
import { WorkspaceDirectoryError } from '@agnes/host'
import {
  rpcError,
  type WorkspaceAddParams,
  type WorkspaceAddResult,
  type WorkspaceEnsureParams,
  type WorkspaceListResult,
  type WorkspaceRemoveParams,
} from '@agnes/protocol'

export function throwWorkspaceRpcError(error: unknown): never {
  if (error instanceof WorkspaceDirectoryError)
    throw rpcError('SEMANTIC_REJECTED', { code: 'WORKSPACE_INVALID', reason: error.reason })
  if (error instanceof SessionWorkspaceConflictError)
    throw rpcError('SEMANTIC_REJECTED', {
      code: 'ID_CONFLICT',
      sessionId: error.sessionKey,
      reason: 'session workspace differs from the original request',
    })
  throw error
}

const workspaceCall = async <T>(_context: CallContext, action: () => Promise<T>): Promise<T> => {
  try {
    return await action()
  } catch (error) {
    throwWorkspaceRpcError(error)
  }
}

/** Registers the workspace control surface; LocalEndpoint enforces initialize/auth first. */
export function registerWorkspaces(
  endpoint: LocalEndpoint,
  catalog: WorkspaceCatalog,
  sessions?: { running(id: string): boolean; archive(id: string): void },
): void {
  endpoint.register('_agnes/v1/workspace.ensure', (params, context) => {
    if (context.conn.authKind !== 'local' || context.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED', { reason: 'local owner required' })
    return workspaceCall<WorkspaceAddResult>(context, async () => ({
      workspace: await catalog.ensure((params as WorkspaceEnsureParams).name),
    }))
  })
  endpoint.register('_agnes/v1/workspace.remove', async (params, context) => {
    if (context.conn.authKind !== 'local' || context.conn.credentialKind !== 'local')
      throw rpcError('CAPABILITY_DENIED', { reason: 'local owner required' })
    if (!sessions) throw rpcError('CAPABILITY_DENIED', { reason: 'workspace removal unavailable' })
    const request = params as WorkspaceRemoveParams
    return catalog.remove(request.workspaceId, request.expectedRevision, sessions)
  })
  endpoint.register('_agnes/v1/workspace.list', (_params, context) =>
    workspaceCall<WorkspaceListResult>(context, () => catalog.list()),
  )
  endpoint.register('_agnes/v1/workspace.add', (params, context) =>
    workspaceCall<WorkspaceAddResult>(context, async () => ({
      workspace: await catalog.add((params as WorkspaceAddParams).path),
    })),
  )
}
